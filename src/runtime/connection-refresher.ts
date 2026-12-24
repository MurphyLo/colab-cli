import { UUID } from 'crypto';
import type { Runtime } from '../colab/api.js';
import { ColabClient, ColabRequestError } from '../colab/client.js';
import { log } from '../logging/index.js';
import {
  isRuntimeReleasedError,
  RuntimeReleasedHandler,
} from './release-detection.js';
import { updateServerToken } from './storage.js';

const CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const CHECK_RETRY_MS = 30_000;
// Longer than the interval, so a token is replaced at least one check early.
const REFRESH_MARGIN_MS = 2 * CHECK_INTERVAL_MS;

/**
 * Checks periodically that the runtime is still assigned, and renews its proxy
 * token when that is about to expire. The checks do not keep the runtime
 * alive: the backend decides that from the kernel's activity.
 */
export class ConnectionRefresher {
  private timeout?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private runtimeId?: string;
  private currentToken: string;
  private currentProxyUrl: string;

  constructor(
    private readonly colabClient: Pick<ColabClient, 'listRuntimes' | 'getRuntime'>,
    private readonly serverId: UUID,
    private readonly endpoint: string,
    token: string,
    proxyUrl: string,
    private tokenExpiry: Date,
    private readonly onReleased?: RuntimeReleasedHandler,
  ) {
    this.currentToken = token;
    this.currentProxyUrl = proxyUrl;
  }

  get token(): string {
    return this.currentToken;
  }

  get proxyUrl(): string {
    return this.currentProxyUrl;
  }

  start(): void {
    void this.check();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timeout);
  }

  private async check(): Promise<void> {
    let delay = CHECK_INTERVAL_MS;
    try {
      const runtime = await this.fetchRuntime();
      if (this.stopped) return;
      if (this.tokenExpiry.getTime() - Date.now() < REFRESH_MARGIN_MS) {
        this.adoptToken(runtime);
      }
    } catch (err) {
      if (this.stopped) return;
      if (isRuntimeReleasedError(err)) {
        log.error('Runtime is no longer assigned:', err);
        this.stop();
        await this.onReleased?.(err);
        return;
      }
      log.error('Runtime check failed:', err);
      delay = CHECK_RETRY_MS;
    }
    this.timeout = setTimeout(() => void this.check(), delay);
    this.timeout.unref();
  }

  private async fetchRuntime(): Promise<Runtime> {
    const runtime = this.runtimeId
      ? await this.colabClient.getRuntime(this.runtimeId)
      : (await this.colabClient.listRuntimes()).find((r) => r.endpoint === this.endpoint);
    // The ID of a runtime created in the web UI belongs to its notebook, so
    // it may have moved on to a new VM.
    if (runtime?.endpoint !== this.endpoint) {
      throw new ColabRequestError(`Runtime ${this.endpoint} is not assigned`, 404);
    }
    this.runtimeId = runtime.id;
    return runtime;
  }

  private adoptToken({ proxy }: Runtime): void {
    this.currentToken = proxy.token;
    this.currentProxyUrl = proxy.url;
    this.tokenExpiry = proxy.tokenExpiry;
    updateServerToken(this.serverId, proxy.token, proxy.url, proxy.tokenExpiry);
    log.debug('Connection token refreshed, expires:', proxy.tokenExpiry.toISOString());
  }
}
