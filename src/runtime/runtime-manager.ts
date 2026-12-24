import { createHash, randomUUID, UUID } from 'crypto';
import {
  Runtime,
  Variant,
  Shape,
  variantToMachineType,
  shapeToMachineShape,
  isHighMemOnlyAccelerator,
} from '../colab/api.js';
import { ColabClient } from '../colab/client.js';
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

      return this.adopt(await this.findActive(endpoint));
    }

    const server = this.getLatestServer();
    const runtimes = await this.list();
    if (!server) {
      if (runtimes.length === 1 && adoptSole) {
        return this.adopt(runtimes[0]);
      }
      if (runtimes.length === 0) {
        throw new Error(
          'No runtime found. Create one first with `colab runtime create`.',
        );
      }
      throw new Error(
        `No runtime selected. Active runtimes: ${runtimes.map((r) => r.endpoint).join(', ')}. Use --endpoint to specify.`,
      );
    }

    const listed = runtimes.find((r) => r.endpoint === server.endpoint);
    if (listed) {
      return this.withFreshToken(server, listed);
    }

    await stopDaemon(server.id);
    removeStoredServer(server.id);

    const active = runtimes.map((r) => r.endpoint);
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
    const accelerator = await this.resolveAccelerator(
      options.variant,
      options.accelerator,
    );
    const shape = this.resolveShape(options.variant, accelerator, options.shape);
    const runtime = await this.colabClient.createRuntime({
      variant: options.variant,
      accelerator,
      shape,
      version: options.version,
    });

    const server: StoredServer = {
      ...toServerFields(runtime),
      id: randomUUID(),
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

    // Looked up by endpoint every time: the ID of a runtime created in the web
    // UI may since refer to another VM of the same notebook.
    const runtime = (await this.list()).find((r) => r.endpoint === endpoint);
    if (runtime) {
      await this.colabClient.deleteRuntime(runtime.id);
    } else {
      log.debug('Runtime already unassigned by backend:', endpoint);
    }

    if (server) {
      await stopDaemon(server.id);
      removeStoredServer(server.id);
    }
  }

  async list(): Promise<Runtime[]> {
    return this.colabClient.listRuntimes();
  }

  private async findActive(endpoint: string): Promise<Runtime> {
    const runtime = (await this.list()).find((r) => r.endpoint === endpoint);
    if (!runtime) {
      throw new Error(
        `Runtime ${endpoint} is not active for this account. Run \`colab runtime list\` to see active runtimes.`,
      );
    }
    return runtime;
  }

  /**
   * Best-effort creation time of a runtime: the Jupyter server start time,
   * falling back to the local record for runtimes created by this CLI.
   */
  async getCreatedAt({ endpoint, proxy }: Runtime): Promise<Date | undefined> {
    try {
      const status = await this.colabClient.getJupyterStatus(
        proxy.url,
        proxy.token,
        AbortSignal.timeout(5000),
      );
      return status.started;
    } catch (err) {
      log.debug('Failed to fetch Jupyter status for', endpoint, err);
    }
    return this.getServerByEndpoint(endpoint)?.dateAssigned;
  }

  /**
   * Records a runtime assigned outside this CLI so the daemon-backed commands
   * can use it. The local id is derived from the endpoint, so concurrent
   * adoptions of one runtime share a record and a daemon.
   */
  private async adopt(runtime: Runtime): Promise<StoredServer> {
    const server: StoredServer = {
      ...toServerFields(runtime),
      id: adoptedServerId(runtime.endpoint),
      // The runtime's own start time keeps adoption from making it the
      // default target over runtimes created more recently.
      dateAssigned: (await this.getCreatedAt(runtime)) ?? new Date(),
      kernelName: 'python3',
    };
    storeServer(server);
    log.debug('Adopted runtime created outside this CLI:', runtime.endpoint);
    return server;
  }

  /**
   * Renews a record's proxy token once it has (nearly) expired. Only a running
   * daemon refreshes tokens, so records without one (adopted runtimes, or a
   * daemon that has exited) go stale, and the proxy answers a stale token with
   * 404. `listed` saves the lookup when the caller already has the runtime.
   */
  private async withFreshToken(
    server: StoredServer,
    listed?: Runtime,
  ): Promise<StoredServer> {
    if (server.tokenExpiry.getTime() - Date.now() > TOKEN_RENEW_MARGIN_MS) {
      return server;
    }
    const { proxy } = listed ?? (await this.findActive(server.endpoint));
    updateServerToken(server.id, proxy.token, proxy.url, proxy.tokenExpiry);
    log.debug('Renewed expired proxy token for', server.endpoint);
    return { ...server, proxyUrl: proxy.url, token: proxy.token, tokenExpiry: proxy.tokenExpiry };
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

    const specs = await this.colabClient.listRuntimeSpecs();
    const model = specs.find((s) => s.eligible && s.key.variant === variant)?.key.accelerator;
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

function toServerFields(runtime: Runtime) {
  return {
    label: `Colab ${variantToMachineType(runtime.variant)}${
      runtime.accelerator !== 'NONE' ? ` ${runtime.accelerator}` : ''
    }`,
    variant: runtime.variant,
    accelerator: runtime.accelerator,
    endpoint: runtime.endpoint,
    proxyUrl: runtime.proxy.url,
    token: runtime.proxy.token,
    tokenExpiry: runtime.proxy.tokenExpiry,
  };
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
