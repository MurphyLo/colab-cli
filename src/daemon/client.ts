import net from 'net';
import readline from 'readline';
import { UUID } from 'crypto';
import type { AuthType } from '../colab/api.js';
import type { KernelOutput } from '../jupyter/kernel-connection.js';
import type {
  ClientMessage,
  ServerMessage,
  ExecStatus,
  ExecListEntry,
  ShellStatus,
  ShellListEntry,
  PortForwardListEntry,
} from './protocol.js';
import { encode } from './protocol.js';
import { getSocketPath, isDaemonRunning, startDaemon } from './lifecycle.js';

/** Told about connection trouble while a shell request waits. */
export type ShellNotice = (message: string) => void;

export class ShellRequestError extends Error {
  constructor(message: string, readonly code?: 'id_in_use') {
    super(message);
  }
}

export class DaemonClient {
  private socket?: net.Socket;
  private rl?: readline.Interface;
  private messageQueue: ServerMessage[] = [];
  private waitResolve?: () => void;
  private closed = false;

  async connect(serverId: UUID): Promise<void> {
    if (!(await isDaemonRunning(serverId))) {
      await startDaemon(serverId);
    }

    const socketPath = getSocketPath(serverId);
    this.socket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.connect(socketPath, () => resolve(sock));
      sock.on('error', reject);
    });

    this.closed = false;
    this.rl = readline.createInterface({ input: this.socket });
    this.rl.on('line', (line) => {
      try {
        this.messageQueue.push(JSON.parse(line) as ServerMessage);
        if (this.waitResolve) {
          this.waitResolve();
          this.waitResolve = undefined;
        }
      } catch {}
    });

    this.socket.on('close', () => {
      this.closed = true;
      if (this.waitResolve) {
        this.waitResolve();
        this.waitResolve = undefined;
      }
    });

    this.socket.on('error', () => {});

    const ready = await this.nextMessage();
    if (ready.type !== 'ready') {
      throw new Error(`Expected 'ready' from daemon, got '${ready.type}'`);
    }
  }

  async *exec(
    code: string,
    options?: {
      outputDir?: string;
      handleEphemeralAuth?: (authType: AuthType) => Promise<void>;
      handleStdinRequest?: (prompt: string, password: boolean) => Promise<string>;
    },
  ): AsyncGenerator<KernelOutput> {
    this.send({
      type: 'exec',
      code,
      ...(options?.outputDir ? { outputDir: options.outputDir } : {}),
    });
    yield* this.consumeExecMessages(options);
  }

  async execBackground(code: string, outputDir?: string): Promise<number> {
    this.send({
      type: 'exec',
      code,
      background: true,
      ...(outputDir ? { outputDir } : {}),
    });
    const msg = await this.nextMessage();
    if (msg.type === 'exec_started') return msg.execId;
    if (msg.type === 'exec_error') throw new Error(msg.message);
    throw new Error(`Unexpected response: ${msg.type}`);
  }

  async *execAttach(
    execId: number,
    options?: {
      handleEphemeralAuth?: (authType: AuthType) => Promise<void>;
      handleStdinRequest?: (prompt: string, password: boolean) => Promise<string>;
    },
  ): AsyncGenerator<KernelOutput> {
    this.send({ type: 'exec_attach', execId });
    yield* this.consumeExecMessages(options);
  }

  async execAttachSnapshot(
    execId: number,
    tail?: number,
  ): Promise<{
    outputs: KernelOutput[];
    status: ExecStatus;
    pendingInput?: { prompt: string; password: boolean };
    pendingAuth?: { authType: AuthType; authUrl?: string };
  }> {
    this.send({
      type: 'exec_attach',
      execId,
      noWait: true,
      ...(tail !== undefined ? { tail } : {}),
    });
    const msg = await this.nextMessage();
    if (msg.type === 'exec_attach_batch') {
      return {
        outputs: msg.outputs,
        status: msg.status,
        ...(msg.pendingInput ? { pendingInput: msg.pendingInput } : {}),
        ...(msg.pendingAuth ? { pendingAuth: msg.pendingAuth } : {}),
      };
    }
    if (msg.type === 'exec_error') throw new Error(msg.message);
    throw new Error(`Unexpected response: ${msg.type}`);
  }

  async execList(): Promise<ExecListEntry[]> {
    this.send({ type: 'exec_list' });
    const msg = await this.nextMessage();
    if (msg.type === 'exec_list_result') return msg.executions;
    throw new Error(`Unexpected response: ${msg.type}`);
  }

  async execSend(execId: number, opts: { stdin?: string; interrupt?: boolean }): Promise<void> {
    this.send({
      type: 'exec_send',
      execId,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.interrupt ? { interrupt: true } : {}),
    });
    // Daemons started by older builds never ack exec_send — bound the wait so
    // the CLI fails loudly instead of hanging forever against one.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 10_000);
    });
    try {
      const msg = await Promise.race([this.nextMessage(), timeout]);
      if (msg === 'timeout') {
        throw new Error(
          'Timed out waiting for daemon reply after 10s. The daemon may be busy or running an older build without exec send acks.',
        );
      }
      if (msg.type === 'exec_error') throw new Error(msg.message);
      if (msg.type !== 'exec_send_ack') throw new Error(`Unexpected response: ${msg.type}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async execClear(execId?: number): Promise<number> {
    this.send({ type: 'exec_clear', ...(execId !== undefined ? { execId } : {}) });
    const msg = await this.nextMessage();
    if (msg.type === 'exec_clear_result') return msg.count;
    if (msg.type === 'exec_error') throw new Error(msg.message);
    throw new Error(`Unexpected response: ${msg.type}`);
  }

  async restart(): Promise<void> {
    this.send({ type: 'restart' });
    const msg = await this.nextMessage();
    if (msg.type === 'restart_error') {
      throw new Error(msg.message);
    }
    if (msg.type !== 'restarted') {
      throw new Error(`Unexpected response to restart: ${msg.type}`);
    }
  }

  interrupt(): void {
    this.send({ type: 'interrupt' });
  }

  // ── Shell session methods ──

  async shellOpen(cols: number, rows: number, shellId: number, onNotice?: ShellNotice): Promise<void> {
    this.send({ type: 'shell_open', cols, rows, shellId });
    await this.shellReply('shell_opened', onNotice);
  }

  shellInput(shellId: number, data: string): void {
    this.send({ type: 'shell_input', shellId, data });
  }

  shellResize(shellId: number, cols: number, rows: number): void {
    this.send({ type: 'shell_resize', shellId, cols, rows });
  }

  shellDetach(shellId: number): void {
    this.send({ type: 'shell_detach', shellId });
  }

  /** Attaches to a shell and yields its messages until it closes. */
  async *shellAttach(
    shellId: number,
    cols: number,
    rows: number,
  ): AsyncGenerator<Extract<ServerMessage, { type: 'shell_output' | 'shell_notice' | 'shell_closed' }>> {
    this.send({ type: 'shell_attach', shellId, cols, rows });
    while (true) {
      const msg = await this.nextMessage();
      if (msg.type === 'shell_error') throw new Error(msg.message);
      if (msg.type !== 'shell_output' && msg.type !== 'shell_notice' && msg.type !== 'shell_closed') {
        continue;
      }
      yield msg;
      if (msg.type === 'shell_closed') return;
    }
  }

  /** What a shell shows now, without attaching to it. */
  async shellSnapshot(
    shellId: number,
    tail?: number,
    onNotice?: ShellNotice,
  ): Promise<{ buffered: string; status: ShellStatus; exitCode?: number }> {
    this.send({
      type: 'shell_attach',
      shellId,
      noWait: true,
      ...(tail !== undefined ? { tail } : {}),
    });
    return this.shellReply('shell_attach_batch', onNotice);
  }

  /** All shells of the runtime, or just the given one if it is there. */
  async shellList(shellId?: number, onNotice?: ShellNotice): Promise<ShellListEntry[]> {
    this.send({ type: 'shell_list', ...(shellId !== undefined ? { shellId } : {}) });
    return (await this.shellReply('shell_list_result', onNotice)).shells;
  }

  async shellSend(shellId: number, data: string, onNotice?: ShellNotice): Promise<void> {
    this.send({ type: 'shell_send', shellId, data });
    await this.shellReply('shell_send_ack', onNotice);
  }

  private async shellReply<T extends ServerMessage['type']>(
    type: T,
    onNotice?: ShellNotice,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    while (true) {
      const msg = await this.nextMessage();
      if (msg.type === 'shell_notice') onNotice?.(msg.message);
      else if (msg.type === 'shell_error') throw new ShellRequestError(msg.message, msg.code);
      else if (msg.type === type) return msg as Extract<ServerMessage, { type: T }>;
      else throw new Error(`Unexpected response: ${msg.type}`);
    }
  }

  close(): void {
    this.rl?.close();
    this.socket?.destroy();
    this.socket = undefined;
    this.rl = undefined;
    this.closed = true;
  }

  // ── Port-forward methods ──

  async portForwardCreate(
    localHost: string,
    localPort: number,
    remotePort: number,
    tls?: boolean,
  ): Promise<{
    id: number;
    localHost: string;
    localPort: number;
    remotePort: number;
    proxyUrl: string;
    tls: boolean;
  }> {
    this.send({
      type: 'port_forward_create',
      localHost,
      localPort,
      remotePort,
      ...(tls ? { tls: true } : {}),
    });
    const msg = await this.nextMessage();
    if (msg.type === 'port_forward_created') {
      return {
        id: msg.id,
        localHost: msg.localHost,
        localPort: msg.localPort,
        remotePort: msg.remotePort,
        proxyUrl: msg.proxyUrl,
        tls: msg.tls,
      };
    }
    if (msg.type === 'port_forward_error') throw new Error(msg.message);
    throw new Error(`Unexpected response: ${msg.type}`);
  }

  async portForwardList(): Promise<PortForwardListEntry[]> {
    this.send({ type: 'port_forward_list' });
    const msg = await this.nextMessage();
    if (msg.type === 'port_forward_list_result') return msg.sessions;
    throw new Error(`Unexpected response: ${msg.type}`);
  }

  async portForwardClose(opts: { id?: number; all?: boolean }): Promise<number[]> {
    this.send({
      type: 'port_forward_close',
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      ...(opts.all ? { all: true } : {}),
    });
    const msg = await this.nextMessage();
    if (msg.type === 'port_forward_closed') return msg.ids;
    if (msg.type === 'port_forward_error') throw new Error(msg.message);
    throw new Error(`Unexpected response: ${msg.type}`);
  }

  private async *consumeExecMessages(
    options?: {
      handleEphemeralAuth?: (authType: AuthType) => Promise<void>;
      handleStdinRequest?: (prompt: string, password: boolean) => Promise<string>;
    },
  ): AsyncGenerator<KernelOutput> {
    while (true) {
      const msg = await this.nextMessage();
      switch (msg.type) {
        case 'auth_required': {
          let error: string | undefined;
          try {
            if (!options?.handleEphemeralAuth) {
              throw new Error('No foreground auth handler configured for this exec session');
            }
            await options.handleEphemeralAuth(msg.authType);
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }

          this.send({
            type: 'auth_response',
            requestId: msg.requestId,
            ...(error ? { error } : {}),
          });
          break;
        }

        case 'input_request': {
          try {
            let value = '';
            if (options?.handleStdinRequest) {
              value = await options.handleStdinRequest(msg.prompt, msg.password);
            }
            this.send({ type: 'stdin_reply', value });
          } catch {
            // Interrupted — don't send reply; kernel will be interrupted separately
          }
          break;
        }

        case 'output':
          yield msg.output;
          break;

        case 'exec_done':
          return;

        case 'exec_error':
          throw new Error(msg.message);

        default:
          break;
      }
    }
  }

  private send(msg: ClientMessage): void {
    if (!this.socket || this.closed) throw new Error('Not connected to daemon');
    this.socket.write(encode(msg));
  }

  private async nextMessage(): Promise<ServerMessage> {
    while (this.messageQueue.length === 0) {
      if (this.closed) throw new Error('Daemon connection closed unexpectedly');
      await new Promise<void>((r) => {
        this.waitResolve = r;
      });
    }
    return this.messageQueue.shift()!;
  }
}
