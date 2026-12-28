/**
 * The daemon's single SSH connection to a runtime, carried over the
 * `/colab/ssh` WebSocket.
 *
 * The backend limits how many SSH connections a runtime accepts (one, on the
 * account this was tested with), so everything shares this one: each command
 * and each attached shell is a channel on it. sshd allows ten channels per
 * connection.
 */

import type { Duplex } from 'stream';
import WebSocket, { createWebSocketStream } from 'ws';
import ssh2 from 'ssh2';
import type { Client, ClientChannel, ExecOptions } from 'ssh2';
import {
  COLAB_CLIENT_AGENT_HEADER,
  COLAB_RUNTIME_PROXY_TOKEN_HEADER,
} from '../colab/headers.js';
import { log } from '../logging/index.js';
import { getProxyAgent } from '../utils/proxy.js';
import { reconnectDelay } from '../utils/websocket-health.js';

const PUBKEY_HEADER = 'X-Colab-Ssh-Pubkey';
const HANDSHAKE_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;
// Finds half-open connections, such as after the computer slept.
const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_MAX_MISSED = 2;
const MAX_RETRY_DELAY_WHILE_AWAITED_MS = 5_000;

export interface RemoteResult {
  /** Null when a signal ended the command. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  input?: string;
  /** Wait for the connection however long it takes. */
  patient?: boolean;
  /** Run again if the connection drops. Only for commands without side effects. */
  repeatable?: boolean;
  /** Gives up on a command that was not sent yet. */
  signal?: AbortSignal;
}

/** The connection dropped while a command was running. */
export class ConnectionLostError extends Error {
  constructor() {
    super('The connection to the runtime was lost while a command was running.');
  }
}

/** The `/colab/ssh` endpoint refused the connection. */
export class SshRefusedError extends Error {
  constructor(readonly status: number) {
    super(describeRefusal(status));
  }
}

function describeRefusal(status: number): string {
  switch (status) {
    case 404:
      return 'This runtime does not offer SSH (HTTP 404). Runtimes created before Colab added it need to be recreated.';
    case 429:
      return "The runtime's SSH connection limit is reached (HTTP 429). It may be a connection of ours that dropped, which the backend releases after a few minutes, or colab-cli on another computer.";
    case 502:
      return "The runtime's SSH server is not reachable (HTTP 502).";
    default:
      return `The runtime refused the SSH connection (HTTP ${status}).`;
  }
}

/** How long a request keeps waiting while connecting fails this way. */
function patienceMs(err: unknown): number {
  if (!(err instanceof SshRefusedError)) return 60_000;
  switch (err.status) {
    // A dropped connection was still counted 140 s later when measured.
    case 429:
      return 200_000;
    // Also the answers to an expired token, which the daemon renews in seconds.
    case 401:
    case 403:
    case 404:
      return 20_000;
    default:
      return 60_000;
  }
}

/** For the daemon's log, where it matters when things happened. */
function logEvent(message: string): void {
  log.info(`[${new Date().toISOString()}] ${message}`);
}

interface Waiter {
  since: number;
  patient: boolean;
  /** The longest that any failure so far is worth waiting for. */
  patienceMs: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

export interface SshConnectionEvents {
  /** An attempt to connect failed; another one follows. */
  onRetry?: (err: Error) => void;
  onConnected?: () => void;
  onDisconnected?: () => void;
}

export class SshConnection {
  private client?: Client;
  private readonly waiters = new Set<Waiter>();
  private queue: Promise<unknown> = Promise.resolve();
  private connecting = false;
  private reconnect = false;
  private closed = false;
  private wake?: () => void;
  private abortDial?: () => void;
  private connections = 0;
  private downSince = 0;
  // Made for this process and never stored: the endpoint authorizes whichever
  // key comes with the request, which the proxy token authenticates.
  private readonly key = ssh2.utils.generateKeyPairSync('ed25519');

  constructor(
    private readonly getProxyUrl: () => string,
    private readonly getToken: () => string,
    private readonly events: SshConnectionEvents = {},
  ) {}

  get isConnected(): boolean {
    return this.client !== undefined;
  }

  /** Changes with every new connection. */
  get generation(): number {
    return this.connections;
  }

  /**
   * Runs a command to completion. Commands run one at a time, which keeps
   * them to a single channel.
   */
  async run(command: string, options: RunOptions = {}): Promise<RemoteResult> {
    for (;;) {
      await this.ready(options);
      const turn = this.queue.then(() => {
        options.signal?.throwIfAborted();
        // Dropped while queued: nothing was sent, so wait and queue again.
        return this.client ? this.exec(this.client, command, options.input) : undefined;
      });
      this.queue = turn.catch(() => {});
      try {
        const result = await turn;
        if (result) return result;
      } catch (err) {
        if (!(options.repeatable && err instanceof ConnectionLostError)) throw err;
      }
    }
  }

  /** Starts a command on a terminal of its own. */
  async openTerminal(
    command: string,
    size: { cols: number; rows: number },
    onOpen: (channel: ClientChannel) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.ready({ signal });
    const client = this.client;
    if (!client) throw new ConnectionLostError();
    const pty = { term: 'xterm-256color', ...size, width: 0, height: 0 };
    await this.openChannel(client, command, { pty }, onOpen);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abortDial?.();
    this.wake?.();
    const client = this.client;
    this.client = undefined;
    client?.destroy();
    this.rejectWaiters(() => new Error('The connection to the runtime was closed.'));
  }

  private async ready({ patient = false, signal }: RunOptions): Promise<void> {
    if (this.closed) throw new Error('The connection to the runtime was closed.');
    signal?.throwIfAborted();
    if (this.client) return;
    let abort = () => {};
    try {
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = { since: Date.now(), patient, patienceMs: 0, resolve, reject };
        abort = () => {
          this.waiters.delete(waiter);
          reject(signal!.reason);
        };
        signal?.addEventListener('abort', abort);
        this.waiters.add(waiter);
        this.wake?.();
        void this.connectLoop();
      });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  /** Tries until connected, or until nothing needs the connection any more. */
  private async connectLoop(): Promise<void> {
    if (this.connecting) return;
    this.connecting = true;
    let logged: string | undefined;
    try {
      for (let attempt = 1; !this.closed && (this.reconnect || this.waiters.size > 0); attempt++) {
        try {
          await this.dial();
          logEvent(
            this.connections > 1
              ? `SSH reconnected after ${Math.round((Date.now() - this.downSince) / 1000)}s (attempt ${attempt})`
              : `SSH connected (attempt ${attempt})`,
          );
          return;
        } catch (err) {
          if (this.closed) return;
          const error = err instanceof Error ? err : new Error(String(err));
          // Retries go on for as long as it takes, so repeats are left out.
          if (error.message !== logged) logEvent(`SSH connection attempt ${attempt} failed: ${error.message}`);
          logged = error.message;
          for (const w of this.waiters) w.patienceMs = Math.max(w.patienceMs, patienceMs(error));
          this.rejectWaiters(
            () => error,
            (w) => !w.patient && Date.now() - w.since >= w.patienceMs,
          );
          this.events.onRetry?.(error);
        }
        await this.pause(attempt);
      }
    } finally {
      this.connecting = false;
    }
  }

  private pause(attempt: number): Promise<void> {
    const delay = reconnectDelay(attempt);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(
        done,
        this.waiters.size > 0 ? Math.min(delay, MAX_RETRY_DELAY_WHILE_AWAITED_MS) : delay,
      );
      this.wake = done;
    });
  }

  private async dial(): Promise<void> {
    const { ws, stream } = await this.openWebSocket();
    const client = new ssh2.Client();
    let failure: Error | undefined;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.abortDial = undefined;
        if (!err) return resolve();
        ws.terminate();
        reject(err);
      };
      this.abortDial = () => settle(new Error('Connection attempt cancelled'));
      client.on('error', (err) => {
        failure = err;
        settle(err);
        client.destroy();
      });
      client.once('close', () => settle(new Error('The SSH connection closed while it was being set up.')));
      client.once('ready', () => settle());
      // The host key is not checked: every VM has a new one, and TLS and the
      // proxy token already establish which runtime this is.
      client.connect({
        sock: stream,
        username: 'root',
        privateKey: this.key.private,
        readyTimeout: HANDSHAKE_TIMEOUT_MS,
        keepaliveInterval: KEEPALIVE_INTERVAL_MS,
        keepaliveCountMax: KEEPALIVE_MAX_MISSED,
      });
    });

    this.client = client;
    this.connections++;
    this.reconnect = true;
    client.once('close', () => {
      // A half-open socket would otherwise linger, and with it our slot.
      ws.terminate();
      if (this.client !== client) return;
      this.client = undefined;
      this.downSince = Date.now();
      logEvent(`SSH connection lost${failure ? `: ${failure.message}` : ''}`);
      this.events.onDisconnected?.();
      void this.connectLoop();
    });
    this.events.onConnected?.();
    for (const waiter of this.waiters) waiter.resolve();
    this.waiters.clear();
  }

  private openWebSocket(): Promise<{ ws: WebSocket; stream: Duplex }> {
    const url = `${this.getProxyUrl().replace(/^http/, 'ws').replace(/\/$/, '')}/colab/ssh`;
    const agent = getProxyAgent(url);
    // No Origin header: the endpoint answers 403 to requests that have one.
    const ws = new WebSocket(url, {
      headers: {
        [COLAB_RUNTIME_PROXY_TOKEN_HEADER.key]: this.getToken(),
        [COLAB_CLIENT_AGENT_HEADER.key]: COLAB_CLIENT_AGENT_HEADER.value,
        [PUBKEY_HEADER]: this.key.public,
      },
      ...(agent ? { agent } : {}),
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    // Made before the socket opens, so the server's greeting is not missed.
    const stream = createWebSocketStream(ws);
    stream.on('error', (err) => log.debug('SSH transport error:', err.message));
    // Otherwise a close from the other side only ends the stream, and ssh2
    // goes on waiting until its keepalive fails.
    ws.once('close', () => stream.destroy());
    return new Promise((resolve, reject) => {
      const fail = (err: Error) => {
        this.abortDial = undefined;
        reject(err);
        ws.terminate();
      };
      this.abortDial = () => fail(new Error('Connection attempt cancelled'));
      ws.on('error', (err) => reject(err));
      ws.once('close', () => reject(new Error('The connection closed while it was being set up.')));
      ws.once('unexpected-response', (_req, res) => {
        res.resume();
        fail(new SshRefusedError(res.statusCode ?? 0));
      });
      ws.once('open', () => {
        this.abortDial = undefined;
        resolve({ ws, stream });
      });
    });
  }

  private exec(client: Client, command: string, input = ''): Promise<RemoteResult> {
    return new Promise((resolve, reject) => {
      this.openChannel(client, command, {}, (channel) => {
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        const timer = setTimeout(() => {
          reject(new Error(`The runtime did not answer within ${COMMAND_TIMEOUT_MS / 1000}s.`));
          channel.close();
        }, COMMAND_TIMEOUT_MS);
        channel.on('data', (chunk: Buffer) => stdout.push(chunk));
        channel.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
        channel.on('error', (err: Error) => log.debug('SSH channel error:', err.message));
        channel.on('close', (code?: number | null) => {
          clearTimeout(timer);
          // sshd always reports how a command ended, unless the connection dropped.
          if (code === undefined) reject(new ConnectionLostError());
          else {
            resolve({
              code,
              stdout: Buffer.concat(stdout).toString('utf8'),
              stderr: Buffer.concat(stderr).toString('utf8'),
            });
          }
        });
        channel.end(input);
      }).catch(reject);
    });
  }

  /**
   * @param onOpen gets the channel before anything else is read from the
   *   connection; a listener added later could miss a short command's end.
   */
  private openChannel(
    client: Client,
    command: string,
    options: ExecOptions,
    onOpen: (channel: ClientChannel) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const lost = () => reject(new ConnectionLostError());
      client.once('close', lost);
      try {
        client.exec(command, options, (err, channel) => {
          client.off('close', lost);
          if (err) {
            reject(this.client === client ? err : new ConnectionLostError());
            return;
          }
          onOpen(channel);
          resolve();
        });
      } catch {
        // ssh2 throws "Not connected" when the socket is already gone.
        client.off('close', lost);
        lost();
      }
    });
  }

  private rejectWaiters(error: () => Error, when: (w: Waiter) => boolean = () => true): void {
    for (const waiter of this.waiters) {
      if (!when(waiter)) continue;
      this.waiters.delete(waiter);
      waiter.reject(error());
    }
  }
}
