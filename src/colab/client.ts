import { randomUUID } from 'crypto';
import { z } from 'zod';
import { log } from '../logging/index.js';
import {
  ApiErrorBodySchema,
  AUTH_TYPE_TO_API,
  AuthType,
  ConsumptionUserInfo,
  ConsumptionUserInfoSchema,
  CreateRuntimeOperation,
  CreateRuntimeOperationSchema,
  CredentialsPropagationResult,
  JupyterStatus,
  JupyterStatusSchema,
  ListRuntimesResponseSchema,
  OperationStatus,
  Resources,
  ResourcesSchema,
  Runtime,
  RuntimeProxyToken,
  RuntimeProxyTokenSchema,
  RuntimeSchema,
  RuntimeSpec,
  RuntimeSpecsSchema,
  Shape,
  SHAPE_TO_API,
  Variant,
  VARIANT_TO_API,
  variantToMachineType,
} from './api.js';
import {
  ACCEPT_JSON_HEADER,
  AUTHORIZATION_HEADER,
  COLAB_CLIENT_AGENT_HEADER,
  COLAB_RUNTIME_PROXY_TOKEN_HEADER,
  COLAB_VS_CODE_APP_NAME,
  COLAB_VS_CODE_EXTENSION_VERSION,
  CONTENT_TYPE_JSON_HEADER,
} from './headers.js';

const XSSI_PREFIX = ")]}'\n";

/** `google.rpc.Code.FAILED_PRECONDITION` */
const FAILED_PRECONDITION = 9;

// The backend gives up on an assignment after 180s. It is awaited in shorter
// requests, since an idle connection may not survive that long behind a proxy.
const CREATE_TIMEOUT_MS = 200_000;
const WAIT_REQUEST_SECONDS = 30;
const WAIT_RETRY_DELAY_MS = 1_000;

export interface CreateRuntimeParams {
  variant: Variant;
  accelerator?: string;
  shape?: Shape;
  version?: string;
}

interface IssueRequestOptions {
  requireAccessToken?: boolean;
}

export class ColabClient {
  constructor(
    private readonly colabDomain: URL,
    private readonly colabGapiDomain: URL,
    private readonly colabPublicApiDomain: URL,
    private getAccessToken: () => Promise<string>,
    private readonly onAuthError?: () => Promise<void>,
  ) {}

  async getConsumptionUserInfo(signal?: AbortSignal): Promise<ConsumptionUserInfo> {
    const url = new URL('v1/user-info', this.colabGapiDomain);
    url.searchParams.set('get_ccu_consumption_info', 'true');
    return await this.issueRequest(url, { method: 'GET', signal }, ConsumptionUserInfoSchema);
  }

  /** Lists the runtime specs of the service, with the account's eligibility. */
  async listRuntimeSpecs(signal?: AbortSignal): Promise<RuntimeSpec[]> {
    const response = await this.issueRequest(
      new URL('v1beta/runtimespecs', this.colabPublicApiDomain),
      { method: 'GET', signal },
      RuntimeSpecsSchema,
    );
    return response.runtimeSpecs;
  }

  async listRuntimes(signal?: AbortSignal): Promise<Runtime[]> {
    const response = await this.issueRequest(
      new URL('v1beta/runtimes', this.colabPublicApiDomain),
      { method: 'GET', signal },
      ListRuntimesResponseSchema,
    );
    return response.runtimes;
  }

  async getRuntime(id: string, signal?: AbortSignal): Promise<Runtime> {
    return await this.issueRequest(
      this.runtimeUrl(id),
      { method: 'GET', signal },
      RuntimeSchema,
    );
  }

  /** Creates a runtime and waits until it is ready to connect to. */
  async createRuntime(params: CreateRuntimeParams, signal?: AbortSignal): Promise<Runtime> {
    const url = new URL('v1beta/runtimes', this.colabPublicApiDomain);
    url.searchParams.set('requestId', randomUUID());
    let operation = await this.issueRequest(
      url,
      {
        method: 'POST',
        headers: { [CONTENT_TYPE_JSON_HEADER.key]: CONTENT_TYPE_JSON_HEADER.value },
        body: JSON.stringify({
          runtimeSpec: {
            variant: VARIANT_TO_API[params.variant],
            accelerator: params.accelerator ?? 'NONE',
            shape: SHAPE_TO_API[params.shape ?? Shape.STANDARD],
          },
          version: params.version,
        }),
        signal,
      },
      CreateRuntimeOperationSchema,
    );
    if (!operation.done) {
      operation = await this.waitForRuntime(operation, signal);
    }
    if (operation.error) {
      throw toCreateRuntimeError(operation.error, params);
    }
    if (!operation.response) {
      throw new Error('Colab reported the runtime as created but did not return it.');
    }
    return operation.response;
  }

  /** Deletes a runtime; one that is already gone counts as deleted. */
  async deleteRuntime(id: string, signal?: AbortSignal): Promise<void> {
    const url = this.runtimeUrl(id);
    url.searchParams.set('allowMissing', 'true');
    await this.issueRequest(url, { method: 'DELETE', signal });
  }

  /**
   * Gets a proxy token for a port other than Jupyter's. The public API only
   * hands out the Jupyter connection.
   */
  async getPortToken(
    endpoint: string,
    port: number,
    signal?: AbortSignal,
  ): Promise<RuntimeProxyToken> {
    const url = new URL('v1/runtime-proxy-token', this.colabGapiDomain);
    url.searchParams.set('endpoint', endpoint);
    url.searchParams.set('port', String(port));
    return await this.issueRequest(url, { method: 'GET', signal }, RuntimeProxyTokenSchema);
  }

  async propagateCredentials(
    endpoint: string,
    params: { authType: AuthType; dryRun: boolean },
    signal?: AbortSignal,
  ): Promise<CredentialsPropagationResult> {
    try {
      await this.issueRequest(
        new URL('v1/credential-propagation:enable', this.colabGapiDomain),
        {
          method: 'POST',
          headers: { [CONTENT_TYPE_JSON_HEADER.key]: CONTENT_TYPE_JSON_HEADER.value },
          body: JSON.stringify({
            endpoint,
            accessTokenType: AUTH_TYPE_TO_API[params.authType],
            dryRun: params.dryRun,
            version: '2',
          }),
          signal,
        },
      );
      return { success: true };
    } catch (error) {
      const unauthorizedRedirectUri = extractConsentUrl(error);
      if (!unauthorizedRedirectUri) throw error;
      return { success: false, unauthorizedRedirectUri };
    }
  }

  /**
   * Gets the resources (RAM, disk, GPU) for a given runtime.
   *
   * @param proxyUrl - The runtime proxy base URL.
   * @param token - The runtime proxy token.
   * @param signal - Optional {@link AbortSignal} to cancel the request.
   * @returns The resources information.
   */
  async getResources(
    proxyUrl: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<Resources> {
    const url = new URL('api/colab/resources', proxyUrl);
    const headers = {
      [COLAB_RUNTIME_PROXY_TOKEN_HEADER.key]: token,
    };

    return await this.issueRequest(
      url,
      { method: 'GET', headers, signal },
      ResourcesSchema,
    );
  }

  /**
   * Gets the Jupyter server status for a given runtime. Its `started` field
   * approximates when the runtime was created, which the assignments API
   * does not expose.
   *
   * @param proxyUrl - The runtime proxy base URL.
   * @param token - The runtime proxy token.
   * @param signal - Optional {@link AbortSignal} to cancel the request.
   * @returns The Jupyter server status.
   */
  async getJupyterStatus(
    proxyUrl: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<JupyterStatus> {
    const url = new URL('api/status', proxyUrl);
    const headers = {
      [COLAB_RUNTIME_PROXY_TOKEN_HEADER.key]: token,
    };

    return await this.issueRequest(
      url,
      { method: 'GET', headers, signal },
      JupyterStatusSchema,
    );
  }

  async getRuntimeVersions(signal?: AbortSignal): Promise<string[]> {
    const url = new URL('vscode/experiment-state', this.colabDomain);
    const ExperimentStateSchema = z.object({
      experiments: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()]))]).optional())
        .optional(),
    });
    const result = await this.issueRequest(
      url,
      { method: 'GET', signal },
      ExperimentStateSchema,
      { requireAccessToken: false },
    );
    const versions = result.experiments?.['runtime_version_names'];
    if (Array.isArray(versions) && versions.every((v) => typeof v === 'string')) {
      return versions as string[];
    }
    return [];
  }

  private runtimeUrl(id: string): URL {
    return new URL(`v1beta/runtimes/${encodeURIComponent(id)}`, this.colabPublicApiDomain);
  }

  private async waitForRuntime(
    operation: CreateRuntimeOperation,
    signal?: AbortSignal,
  ): Promise<CreateRuntimeOperation> {
    if (!operation.name) {
      throw new Error('Colab did not return an operation to track the runtime creation.');
    }
    const url = new URL(`v1/${operation.name}:wait`, this.colabPublicApiDomain);
    url.searchParams.set('timeout', `${WAIT_REQUEST_SECONDS}s`);
    const deadline = Date.now() + CREATE_TIMEOUT_MS;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const latest = await this.issueRequest(
          url,
          { method: 'GET', signal },
          CreateRuntimeOperationSchema,
        );
        if (latest.done) return latest;
        lastError = undefined;
      } catch (error) {
        // The runtime is being created regardless, so a dropped connection or
        // a server error only costs another request.
        if (signal?.aborted || !isTransientError(error)) throw error;
        log.debug('Waiting for the runtime failed, retrying:', error);
        lastError = error;
      }
      // The server may answer before the timeout without being done.
      await new Promise((resolve) => setTimeout(resolve, WAIT_RETRY_DELAY_MS));
    }
    throw new Error(
      `Runtime was not ready after ${CREATE_TIMEOUT_MS / 1000}s. It may still be starting: check \`colab runtime list\` before creating another.`,
      { cause: lastError },
    );
  }

  private async issueRequest<T extends z.ZodType>(
    endpoint: URL,
    init: RequestInit,
    schema: T,
    options?: IssueRequestOptions,
  ): Promise<z.infer<T>>;

  private async issueRequest(endpoint: URL, init: RequestInit): Promise<void>;

  private async issueRequest(
    endpoint: URL,
    init: RequestInit,
    schema?: z.ZodType,
    { requireAccessToken = true }: IssueRequestOptions = {},
  ): Promise<unknown> {
    if (endpoint.hostname === this.colabDomain.hostname) {
      endpoint.searchParams.set('authuser', '0');
    }

    let response: Response | undefined;
    const requestHeaders = new Headers(init.headers as HeadersInit);
    requestHeaders.set('User-Agent', 'node');
    requestHeaders.set(ACCEPT_JSON_HEADER.key, ACCEPT_JSON_HEADER.value);
    requestHeaders.set(COLAB_CLIENT_AGENT_HEADER.key, COLAB_CLIENT_AGENT_HEADER.value);
    requestHeaders.set(COLAB_VS_CODE_APP_NAME.key, COLAB_VS_CODE_APP_NAME.value);
    requestHeaders.set(COLAB_VS_CODE_EXTENSION_VERSION.key, COLAB_VS_CODE_EXTENSION_VERSION.value);

    for (let attempt = 0; attempt < 2; attempt++) {
      if (requireAccessToken) {
        const token = await this.getAccessToken();
        requestHeaders.set(AUTHORIZATION_HEADER.key, `Bearer ${token}`);
      }

      response = await fetch(endpoint.toString(), {
        ...init,
        headers: requestHeaders,
      });
      if (response.ok) {
        break;
      }

      if (response.status === 401 && this.onAuthError && attempt < 1) {
        await this.onAuthError();
      } else {
        break;
      }
    }

    if (!response) {
      return;
    }

    if (!response.ok) {
      let errorBody: string | undefined;
      try {
        errorBody = await response.text();
      } catch {
        // Ignore errors reading the body
      }
      throw new ColabRequestError(
        `Failed to issue request ${init.method} ${endpoint.toString()}: ${response.statusText}` +
          (errorBody ? `\nResponse body: ${errorBody}` : ''),
        response.status,
        errorBody,
      );
    }

    if (!schema) {
      return;
    }

    const body = await response.text();
    return schema.parse(JSON.parse(stripXssiPrefix(body)));
  }
}

export class TooManyAssignmentsError extends Error {}

/** Error thrown when the requested machine accelerator is unavailable. */
export class AcceleratorUnavailableError extends Error {
  constructor(readonly requested: string, detail?: string) {
    super(`Requested accelerator "${requested}" is unavailable${detail ? `: ${detail}` : ''}`);
  }
}

export class DenylistedError extends Error {}
export class InsufficientQuotaError extends Error {}

export class ColabRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly responseBody?: string,
  ) {
    super(message);
  }
}

function stripXssiPrefix(v: string): string {
  if (!v.startsWith(XSSI_PREFIX)) {
    return v;
  }
  return v.slice(XSSI_PREFIX.length);
}

function toCreateRuntimeError(status: OperationStatus, params: CreateRuntimeParams): Error {
  const kind = params.accelerator ?? variantToMachineType(params.variant);
  const reason = status.details?.find((d) => d.reason)?.reason;
  switch (reason) {
    case 'TOO_MANY_ACTIVE_RUNTIMES':
      return new TooManyAssignmentsError(
        `Concurrent runtime limit reached for ${kind}. ` +
          `Destroy an existing ${kind} runtime first (colab runtime destroy -e <endpoint>).`,
      );
    case 'DENYLISTED':
      return new DenylistedError('This account has been blocked from accessing Colab servers.');
    case 'QUOTA_EXCEEDED_USAGE_TIME':
      return new InsufficientQuotaError('You have insufficient quota to assign this server.');
  }
  if (status.code === FAILED_PRECONDITION && params.accelerator) {
    return new AcceleratorUnavailableError(params.accelerator, status.message);
  }
  return new Error(
    `Failed to create runtime: ${status.message || 'unknown error'} (code ${status.code ?? 'unknown'}${reason ? `, ${reason}` : ''})`,
  );
}

/** The consent page URL, if the request failed for lack of user consent. */
function extractConsentUrl(error: unknown): string | undefined {
  if (!(error instanceof ColabRequestError) || error.status !== 400 || !error.responseBody) {
    return undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(stripXssiPrefix(error.responseBody));
  } catch {
    return undefined;
  }
  // Other details may ride along, in any order.
  return ApiErrorBodySchema.safeParse(body).data?.error.details?.find(
    (d) => d.reason === 'OAUTH_CONSENT_REQUIRED',
  )?.metadata?.unauthorized_redirect_uri;
}

function isTransientError(error: unknown): boolean {
  // fetch rejects with a TypeError when the connection fails.
  return error instanceof TypeError || (error instanceof ColabRequestError && error.status >= 500);
}
