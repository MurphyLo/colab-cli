import { createHash, randomUUID, UUID } from 'crypto';
import {
  Assignment,
  ListedAssignment,
  Variant,
  Shape,
  variantToMachineType,
  shapeToMachineShape,
  isHighMemOnlyAccelerator,
} from '../colab/api.js';
import { ColabClient, ColabRequestError } from '../colab/client.js';
import { log } from '../logging/index.js';
import { startDaemon, stopDaemon } from '../daemon/lifecycle.js';
import {
  StoredServer,
  listStoredServers,
  storeServer,
  removeStoredServer,
  updateServerToken,
} from './storage.js';

// Shorter than the daemon's own refresh margin, so records a live daemon
// serves are left to it.
const TOKEN_RENEW_MARGIN_MS = 60 * 1000;

export class RuntimeManager {
  constructor(private readonly colabClient: ColabClient) {}

  /**
   * Picks the runtime a command acts on. An explicit endpoint without a local
   * record (a runtime created in the Colab web UI or on another machine) is
   * adopted if the account still has it. Without an endpoint, the newest local
   * record wins; with none, a sole active runtime is adopted unless
   * `adoptSole` is false. The returned record's proxy token is usable.
   */
  async resolveTarget(
    endpoint?: string,
    { adoptSole = true }: { adoptSole?: boolean } = {},
  ): Promise<StoredServer> {
    if (endpoint) {
      const server = this.getServerByEndpoint(endpoint);
      if (server) return this.withFreshToken(server);

      const assignment = (await this.list()).find((a) => a.endpoint === endpoint);
      if (!assignment) {
        throw new Error(
          `Runtime ${endpoint} is not active for this account. Run \`colab runtime list\` to see active runtimes.`,
        );
      }
      return this.adopt(assignment);
    }

    const server = this.getLatestServer();
    const assignments = await this.list();
    if (!server) {
      if (assignments.length === 1 && adoptSole) {
        return this.adopt(assignments[0]);
      }
      if (assignments.length === 0) {
        throw new Error(
          'No runtime found. Create one first with `colab runtime create`.',
        );
      }
      throw new Error(
        `No runtime selected. Active runtimes: ${assignments.map((a) => a.endpoint).join(', ')}. Use --endpoint to specify.`,
      );
    }

    const listed = assignments.find((a) => a.endpoint === server.endpoint);
    if (listed) {
      return this.withFreshToken(server, listed);
    }

    await stopDaemon(server.id);
    removeStoredServer(server.id);

    const active = assignments.map((a) => a.endpoint);
    if (active.length === 0) {
      throw new Error(
        `Runtime ${server.endpoint} is no longer active (stale local record removed). No active runtimes — create one with \`colab runtime create\`.`,
      );
    }
    throw new Error(
      `Runtime ${server.endpoint} is no longer active (stale local record removed). Active runtimes: ${active.join(', ')}. Use --endpoint to specify.`,
    );
  }

  async create(options: {
    variant: Variant;
    accelerator?: string;
    shape?: Shape;
    version?: string;
    kernelName?: string;
    note?: string;
  }): Promise<StoredServer> {
    const id = randomUUID();
    const accelerator = await this.resolveAccelerator(
      options.variant,
      options.accelerator,
    );
    const shape = this.resolveShape(options.variant, accelerator, options.shape);
    const { assignment } = await this.colabClient.assign(id, {
      variant: options.variant,
      accelerator,
      shape,
      version: options.version,
    });

    const tokenExpiry = new Date(
      Date.now() + assignment.runtimeProxyInfo.tokenExpiresInSeconds * 1000,
    );

    const assignedVariant = (assignment.variant ?? Variant.DEFAULT) as Variant;
    const server: StoredServer = {
      id,
      label: `Colab ${variantToMachineType(assignedVariant)}${
        assignment.accelerator !== 'NONE' ? ` ${assignment.accelerator}` : ''
      }`,
      variant: assignedVariant,
      accelerator: assignment.accelerator,
      endpoint: assignment.endpoint,
      proxyUrl: assignment.runtimeProxyInfo.url,
      token: assignment.runtimeProxyInfo.token,
      tokenExpiry,
      dateAssigned: new Date(),
      kernelName: options.kernelName ?? 'python3',
      note: options.note,
    };

    storeServer(server);
    await startDaemon(server.id);
    return server;
  }

  async destroy(endpoint: string): Promise<void> {
    const servers = listStoredServers();
    const server = servers.find((s) => s.endpoint === endpoint);

    try {
      await this.colabClient.unassign(endpoint);
    } catch (err) {
      if (!(err instanceof ColabRequestError && err.status === 404)) {
        throw err;
      }
      log.debug('Runtime already unassigned by backend:', endpoint);
    }

    if (server) {
      await stopDaemon(server.id);
      removeStoredServer(server.id);
    }
  }

  async list(): Promise<ListedAssignment[]> {
    return this.colabClient.listAssignments();
  }

  /**
   * Best-effort creation time of a runtime: the Jupyter server start time,
   * falling back to the local record for runtimes created by this CLI.
   */
  async getCreatedAt(assignment: ListedAssignment): Promise<Date | undefined> {
    const proxy = assignment.runtimeProxyInfo;
    if (proxy) {
      try {
        const status = await this.colabClient.getJupyterStatus(
          proxy.url,
          proxy.token,
          AbortSignal.timeout(5000),
        );
        return status.started;
      } catch (err) {
        log.debug('Failed to fetch Jupyter status for', assignment.endpoint, err);
      }
    }
    return this.getServerByEndpoint(assignment.endpoint)?.dateAssigned;
  }

  /**
   * Records a runtime assigned outside this CLI so the daemon-backed commands
   * can use it. The local id is derived from the endpoint, so concurrent
   * adoptions of one runtime share a record and a daemon.
   */
  private async adopt(assignment: ListedAssignment): Promise<StoredServer> {
    const proxy =
      assignment.runtimeProxyInfo ??
      (await this.colabClient.refreshConnection(assignment.endpoint));
    const server: StoredServer = {
      id: adoptedServerId(assignment.endpoint),
      label: `Colab ${variantToMachineType(assignment.variant)}${
        assignment.accelerator !== 'NONE' ? ` ${assignment.accelerator}` : ''
      }`,
      variant: assignment.variant,
      accelerator: assignment.accelerator,
      endpoint: assignment.endpoint,
      proxyUrl: proxy.url,
      token: proxy.token,
      tokenExpiry: new Date(Date.now() + proxy.tokenExpiresInSeconds * 1000),
      // The runtime's own start time keeps adoption from making it the
      // default target over runtimes created more recently.
      dateAssigned: (await this.getCreatedAt(assignment)) ?? new Date(),
      kernelName: 'python3',
    };
    storeServer(server);
    log.debug('Adopted runtime created outside this CLI:', assignment.endpoint);
    return server;
  }

  /**
   * Renews a record's proxy token once it has (nearly) expired. Only a running
   * daemon refreshes tokens, so records without one (adopted runtimes, or a
   * daemon that has exited) go stale, and the proxy answers a stale token with
   * 404. A token from the assignments listing is used when there is one.
   */
  private async withFreshToken(
    server: StoredServer,
    listed?: ListedAssignment,
  ): Promise<StoredServer> {
    if (server.tokenExpiry.getTime() - Date.now() > TOKEN_RENEW_MARGIN_MS) {
      return server;
    }
    const proxy =
      listed?.runtimeProxyInfo ??
      (await this.colabClient.refreshConnection(server.endpoint));
    const tokenExpiry = new Date(Date.now() + proxy.tokenExpiresInSeconds * 1000);
    updateServerToken(server.id, proxy.token, proxy.url, tokenExpiry);
    log.debug('Renewed expired proxy token for', server.endpoint);
    return { ...server, proxyUrl: proxy.url, token: proxy.token, tokenExpiry };
  }

  getLatestServer(): StoredServer | undefined {
    const servers = listStoredServers();
    if (servers.length === 0) return undefined;
    return servers.sort(
      (a, b) => b.dateAssigned.getTime() - a.dateAssigned.getTime(),
    )[0];
  }

  getServerByEndpoint(endpoint: string): StoredServer | undefined {
    return listStoredServers().find((s) => s.endpoint === endpoint);
  }

  private async resolveAccelerator(
    variant: Variant,
    accelerator?: string,
  ): Promise<string | undefined> {
    if (variant === Variant.DEFAULT) {
      return undefined;
    }

    if (accelerator) {
      return accelerator.toUpperCase();
    }

    const eligibleModels =
      this.colabClient
        .getUserInfo()
        .then(
          (userInfo) =>
            userInfo.eligibleAccelerators.find((acc) => acc.variant === variant)
              ?.models ?? [],
        );

    const model = (await eligibleModels)[0];
    if (!model) {
      throw new Error(
        `No eligible ${variantToMachineType(variant)} accelerators are available for the current account.`,
      );
    }

    log.debug(
      `Auto-selected ${variantToMachineType(variant)} accelerator: ${model}`,
    );
    return model;
  }

  private resolveShape(
    variant: Variant,
    accelerator: string | undefined,
    requestedShape: Shape | undefined,
  ): Shape | undefined {
    if (variant === Variant.DEFAULT || !accelerator) {
      return requestedShape ?? Shape.STANDARD;
    }

    if (!isHighMemOnlyAccelerator(accelerator)) {
      return requestedShape ?? Shape.STANDARD;
    }

    if (requestedShape === Shape.STANDARD) {
      throw new Error(
        `${variantToMachineType(variant)} ${accelerator} only supports ${shapeToMachineShape(Shape.HIGHMEM)} in CLI semantics. Use --shape high-ram or omit --shape.`,
      );
    }

    return Shape.HIGHMEM;
  }
}

function adoptedServerId(endpoint: string): UUID {
  const hex = createHash('sha256').update(`adopted-runtime:${endpoint}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-') as UUID;
}
