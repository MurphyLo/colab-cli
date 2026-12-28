/**
 * Shell sessions on a runtime.
 *
 * Every shell is a session on a tmux server of our own (`tmux -L colab-cli`),
 * separate from the one behind Colab's web terminal. tmux is the record of
 * which shells exist, how they ended and what they printed, so they outlive
 * both the SSH connection and this daemon. Only a shell somebody is attached
 * to holds an SSH channel.
 */

import { StringDecoder } from 'string_decoder';
import type { ClientChannel } from 'ssh2';
import type { ShellListEntry, ShellStatus } from '../daemon/protocol.js';
import { ConnectionLostError, SshRefusedError } from './ssh-connection.js';
import type { RunOptions, SshConnection, SshConnectionEvents } from './ssh-connection.js';

const TMUX = 'tmux -L colab-cli';
const SESSION_PREFIX = 'cli-';

const MAX_SHELLS = 50;
/** sshd allows ten channels per connection; one is kept for commands. */
const MAX_ATTACHED = 9;
const HISTORY_LINES = 50_000;
/** History shown by an attach, and by a snapshot without `--tail`. */
const REPLAY_LINES = 1_000;
/** How long a shell that ended keeps its last output and exit code. */
const CLOSED_RETENTION_S = 300;

const EXIT_CLOSED = 3;
const EXIT_NOT_FOUND = 4;
const EXIT_TOO_MANY = 5;

type Transport = Pick<
  SshConnection,
  'run' | 'openTerminal' | 'close' | 'isConnected' | 'generation'
>;

/** Whoever is attached to a shell. */
export interface ShellViewer {
  output(data: string): void;
  notice(message: string): void;
  closed(reason: string): void;
}

type Notice = (message: string) => void;

/** Whoever makes a request. */
export interface ShellCaller {
  /** Told about connection trouble while the request waits. */
  notice?: Notice;
  /** Aborted when the caller is gone: what was not sent yet no longer is. */
  signal?: AbortSignal;
}

export class ShellError extends Error {
  constructor(message: string, readonly code?: 'id_in_use') {
    super(message);
  }
}

interface KnownShell {
  startedAt: Date;
  closed: boolean;
  exitCode?: number;
  /** When the shell was first seen closed. */
  closedSeenAt?: number;
}

interface Attachment {
  readonly shellId: number;
  readonly viewer: ShellViewer;
  cols: number;
  rows: number;
  channel?: ClientChannel;
  /** Aborted once the viewer left or was told that the shell closed. */
  readonly released: AbortController;
}

function sessionName(shellId: number): string {
  if (!Number.isSafeInteger(shellId) || shellId < 1) {
    throw new ShellError(`Invalid shell ID: ${shellId}`);
  }
  return `${SESSION_PREFIX}${shellId}`;
}

/** `=` makes tmux match the whole name rather than a prefix. */
const sessionTarget = (shellId: number) => `'=${sessionName(shellId)}'`;
const paneTarget = (shellId: number) => `'=${sessionName(shellId)}:'`;

const dimension = (value: number, fallback: number) =>
  Number.isSafeInteger(value) && value > 0 ? Math.min(value, 1_000) : fallback;

function createScript(shellId: number, cols: number, rows: number): string {
  const onExit =
    `${TMUX} detach-client -E true -s '=#{session_name}'; ` +
    `sleep ${CLOSED_RETENTION_S}; ${TMUX} kill-session -t '=#{session_name}'`;
  return [
    `[ "$(${TMUX} ls 2>/dev/null | wc -l)" -lt ${MAX_SHELLS} ] || exit ${EXIT_TOO_MANY}`,
    // sshd starts commands with a minimal environment. The container's own,
    // which kernels and Colab's web terminal have, is that of its first process.
    `while IFS= read -r -d '' kv; do export "$kv"; done </proc/1/environ`,
    'unset SSH_CLIENT SSH_CONNECTION SSH_TTY MAIL',
    // Options are set again for each shell: the server exits with its last one.
    `${TMUX} start-server` +
      ` \\; set -g history-limit ${HISTORY_LINES}` +
      ' \\; set -g status off' +
      ' \\; set -g remain-on-exit on' +
      " \\; set -g remain-on-exit-format ''" +
      ` \\; set-hook -g pane-died "run-shell -b \\"${onExit}\\""` +
      ` \\; new-session -d -s ${sessionName(shellId)} -x ${cols} -y ${rows} -c /content`,
  ].join('\n');
}

function requireShell(shellId: number): string {
  return `${TMUX} has-session -t ${sessionTarget(shellId)} 2>/dev/null || exit ${EXIT_NOT_FOUND}`;
}

function requireOpenShell(shellId: number): string {
  return (
    `[ "$(${TMUX} display -p -t ${paneTarget(shellId)} '#{pane_dead}')" = 0 ]` +
    ` || exit ${EXIT_CLOSED}`
  );
}

function attachScript(shellId: number, replayHistory: boolean): string {
  const target = paneTarget(shellId);
  return [
    requireShell(shellId),
    // What scrolled off the screen; attaching draws the screen itself.
    ...(replayHistory ? [`${TMUX} capture-pane -p -e -S -${REPLAY_LINES} -E -1 -t ${target}`] : []),
    `if [ "$(${TMUX} display -p -t ${target} '#{pane_dead}')" != 0 ]; then` +
      ` ${TMUX} capture-pane -p -e -t ${target}; exit ${EXIT_CLOSED}; fi`,
    // -d drops a client left over from a connection the server still holds.
    `exec ${TMUX} -u attach -d -t ${sessionTarget(shellId)}`,
  ].join('\n');
}

export class ShellManager implements SshConnectionEvents {
  private transport!: Transport;
  private readonly known = new Map<number, KnownShell>();
  private readonly attachments = new Map<number, Attachment>();
  private readonly waiting = new Set<Notice>();
  private lastNotice?: string;
  private disconnectedAt?: Date;
  /** Whether `known` covers all shells on the runtime. */
  private synced: boolean;

  /**
   * @param mayHaveShells whether shells were left on the runtime earlier.
   *   Without any, listing them need not connect.
   * @param onShellsChanged reports whether the runtime has shells.
   */
  constructor(
    private mayHaveShells: boolean,
    private readonly onShellsChanged: (hasShells: boolean) => void = () => {},
  ) {
    this.synced = !mayHaveShells;
  }

  use(transport: Transport): this {
    this.transport = transport;
    return this;
  }

  // ── Connection events ──

  readonly onConnected = (): void => {
    this.lastNotice = undefined;
  };

  readonly onDisconnected = (): void => {
    this.disconnectedAt = new Date();
    this.announce('Connection lost; reconnecting. Input is not sent until then.');
  };

  readonly onRetry = (err: Error): void => {
    if (err instanceof SshRefusedError) this.announce(`Reconnecting: ${err.message}`);
  };

  private announce(message: string): void {
    if (message === this.lastNotice) return;
    this.lastNotice = message;
    for (const notice of this.waiting) notice(message);
    for (const { viewer } of this.attachments.values()) viewer.notice(message);
  }

  /** Passes connection trouble on to a request for as long as it runs. */
  private async noticing<T>({ notice }: ShellCaller, request: () => Promise<T>): Promise<T> {
    if (!notice) return request();
    if (this.lastNotice) notice(this.lastNotice);
    this.waiting.add(notice);
    try {
      return await request();
    } finally {
      this.waiting.delete(notice);
    }
  }

  // ── Requests ──

  async open(shellId: number, cols: number, rows: number, caller: ShellCaller = {}): Promise<void> {
    const script = createScript(shellId, dimension(cols, 80), dimension(rows, 24));
    const result = await this.noticing(caller, () =>
      this.transport.run(script, { signal: caller.signal }),
    );
    if (result.code === EXIT_TOO_MANY) {
      throw new ShellError(`This runtime already has ${MAX_SHELLS} shells. Exit some of them first.`);
    }
    if (result.stderr.includes('duplicate session')) {
      throw new ShellError(`Shell ${shellId} already exists on this runtime.`, 'id_in_use');
    }
    this.check(shellId, result);
    this.known.set(shellId, { startedAt: new Date(), closed: false });
    this.setMayHaveShells(true);
  }

  async list(caller: ShellCaller = {}): Promise<ShellListEntry[]> {
    if (!this.mayHaveShells) return [];
    if (!this.synced || this.transport.isConnected) {
      await this.noticing(caller, () => this.refresh({ signal: caller.signal }));
    } else {
      // While reconnecting, what we last knew is more useful than waiting.
      this.forgetRemoved();
      if (this.lastNotice) caller.notice?.(this.lastNotice);
      caller.notice?.(
        `Shells are shown as of ${this.disconnectedAt?.toLocaleTimeString()}, when the connection was lost.`,
      );
    }
    return [...this.known.keys()].map((id) => this.entry(id));
  }

  /** Looks a shell up, asking the runtime only when it is not known here. */
  async find(shellId: number, caller: ShellCaller = {}): Promise<ShellListEntry | undefined> {
    if (!this.known.has(shellId)) await this.list(caller);
    return this.known.has(shellId) ? this.entry(shellId) : undefined;
  }

  async send(shellId: number, data: string, caller: ShellCaller = {}): Promise<void> {
    if (data === '') return;
    const buffer = `input-${shellId}`;
    const paste = (flags: string) =>
      `${TMUX} paste-buffer ${flags} -b ${buffer} -t ${paneTarget(shellId)}`;
    const script = [
      requireShell(shellId),
      requireOpenShell(shellId),
      `${TMUX} load-buffer -b ${buffer} - || exit`,
      // Newer versions of tmux escape control characters unless given -S,
      // which older ones reject without pasting anything.
      `${paste('-dr -S')} 2>/dev/null || ${paste('-dr')}`,
    ].join('\n');
    try {
      this.check(
        shellId,
        await this.noticing(caller, () =>
          this.transport.run(script, { input: data, signal: caller.signal }),
        ),
      );
    } catch (err) {
      if (!(err instanceof ConnectionLostError)) throw err;
      throw new ShellError(
        'The connection was lost while sending, so the input may or may not have arrived. ' +
          `Check with \`colab shell attach ${shellId} --no-wait\` before sending it again.`,
      );
    }
  }

  async snapshot(
    shellId: number,
    tail?: number,
    caller: ShellCaller = {},
  ): Promise<{ buffered: string; status: ShellStatus; exitCode?: number }> {
    const lines = Number.isSafeInteger(tail) && tail! > 0 ? Math.min(tail!, HISTORY_LINES) : undefined;
    const script = [
      requireShell(shellId),
      `${TMUX} display -p -t ${paneTarget(shellId)} '#{pane_dead} #{pane_dead_status}'`,
      `${TMUX} capture-pane -p -J -S -${lines ?? REPLAY_LINES} -t ${paneTarget(shellId)}`,
    ].join('\n');
    const result = await this.noticing(caller, () =>
      this.transport.run(script, { repeatable: true, signal: caller.signal }),
    );
    this.check(shellId, result);
    const [state, ...screen] = result.stdout.split('\n');
    const { closed, exitCode } = parsePaneState(state);
    const text = screen.map((line) => line.trimEnd());
    while (text.length > 0 && text[text.length - 1] === '') text.pop();
    return {
      buffered: (lines ? text.slice(-lines) : text).join('\n'),
      status: closed ? 'closed' : 'running',
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  /** Streams a shell to a viewer, taking it over from the one before. */
  async attach(shellId: number, cols: number, rows: number, viewer: ShellViewer): Promise<void> {
    const previous = this.attachments.get(shellId);
    if (!previous && this.attachments.size >= MAX_ATTACHED) {
      throw new ShellError(
        `${MAX_ATTACHED} shells are attached on this runtime, which is the most its SSH connection carries. ` +
          'Detach one with Ctrl+\\ first; it keeps running.',
      );
    }
    const attachment: Attachment = {
      shellId,
      viewer,
      cols: dimension(cols, 80),
      rows: dimension(rows, 24),
      released: new AbortController(),
    };
    this.attachments.set(shellId, attachment);
    if (previous) {
      this.release(previous);
      previous.viewer.closed('detached by another client');
    }
    if (this.lastNotice) viewer.notice(this.lastNotice);
    try {
      await this.stream(attachment, true);
    } catch (err) {
      if (attachment.released.signal.aborted) return;
      this.release(attachment);
      throw err;
    }
  }

  input(shellId: number, viewer: ShellViewer, data: string): void {
    const attachment = this.attachments.get(shellId);
    // Without a channel the viewer has been told that input is not sent.
    if (attachment?.viewer === viewer) attachment.channel?.write(data);
  }

  resize(shellId: number, viewer: ShellViewer, cols: number, rows: number): void {
    const attachment = this.attachments.get(shellId);
    if (attachment?.viewer !== viewer) return;
    attachment.cols = dimension(cols, attachment.cols);
    attachment.rows = dimension(rows, attachment.rows);
    attachment.channel?.setWindow(attachment.rows, attachment.cols, 0, 0);
  }

  /** Detaches a viewer. Its shells keep running. */
  detach(viewer: ShellViewer): void {
    for (const attachment of this.attachments.values()) {
      if (attachment.viewer === viewer) this.release(attachment);
    }
  }

  /** Lets go of the runtime. The shells on it keep running. */
  close(reason: string): void {
    for (const attachment of this.attachments.values()) this.end(attachment, reason);
    this.transport.close();
  }

  // ── Streaming ──

  private async stream(attachment: Attachment, first: boolean): Promise<void> {
    const { shellId, viewer, cols, rows } = attachment;
    const released = attachment.released.signal;
    const onOpen = (channel: ClientChannel) => {
      channel.on('error', () => {});
      if (released.aborted) {
        channel.close();
        return;
      }
      const generation = this.transport.generation;
      const decoder = new StringDecoder('utf8');
      attachment.channel = channel;
      if (attachment.cols !== cols || attachment.rows !== rows) {
        channel.setWindow(attachment.rows, attachment.cols, 0, 0);
      }
      channel.on('data', (chunk: Buffer) => {
        if (!released.aborted) viewer.output(decoder.write(chunk));
      });
      channel.on('close', () => {
        if (released.aborted) return;
        attachment.channel = undefined;
        void this.resume(attachment, generation);
      });
    };
    await this.transport.openTerminal(attachScript(shellId, first), { cols, rows }, onOpen, released);
  }

  /** The stream of an attached shell stopped: attach again, or say why not. */
  private async resume(attachment: Attachment, generation: number): Promise<void> {
    const { shellId } = attachment;
    const released = attachment.released.signal;
    while (!released.aborted) {
      try {
        await this.refresh({ patient: true, signal: released });
        if (released.aborted) return;
        const shell = this.known.get(shellId);
        if (!shell) return this.end(attachment, 'session ended');
        if (shell.closed) {
          return this.end(attachment, shell.exitCode === undefined ? 'exited' : `exited with code ${shell.exitCode}`);
        }
        if (this.transport.generation === generation) {
          return this.end(attachment, 'detached by another client');
        }
        return await this.stream(attachment, false);
      } catch (err) {
        if (err instanceof ConnectionLostError) continue;
        return this.end(attachment, err instanceof Error ? err.message : String(err));
      }
    }
  }

  private end(attachment: Attachment, reason: string): void {
    if (attachment.released.signal.aborted) return;
    this.release(attachment);
    attachment.viewer.closed(reason);
  }

  private release(attachment: Attachment): void {
    attachment.released.abort();
    attachment.channel?.close();
    attachment.channel = undefined;
    if (this.attachments.get(attachment.shellId) === attachment) {
      this.attachments.delete(attachment.shellId);
    }
  }

  // ── State ──

  /** Reads from tmux which shells exist and how they are. */
  private async refresh(options: Pick<RunOptions, 'patient' | 'signal'>): Promise<void> {
    const { code, stdout, stderr } = await this.transport.run(
      `${TMUX} ls -F '#{session_name} #{session_created} #{pane_dead} #{pane_dead_status}'`,
      { ...options, repeatable: true },
    );
    if (code !== 0 && !/no server running|error connecting/.test(stderr)) {
      throw new ShellError(remoteFailure(code, stderr));
    }
    const before = new Map(this.known);
    this.known.clear();
    for (const line of code === 0 ? stdout.split('\n') : []) {
      const match = line.match(/^cli-(\d+) (\d+) (.*)$/);
      if (!match) continue;
      const shellId = Number(match[1]);
      const state = parsePaneState(match[3]);
      this.known.set(shellId, {
        startedAt: new Date(Number(match[2]) * 1000),
        ...state,
        ...(state.closed ? { closedSeenAt: before.get(shellId)?.closedSeenAt ?? Date.now() } : {}),
      });
    }
    this.synced = true;
    this.setMayHaveShells(this.known.size > 0);
  }

  /** Drops the closed shells that the runtime has removed by now. */
  private forgetRemoved(): void {
    for (const [shellId, { closedSeenAt }] of this.known) {
      if (closedSeenAt !== undefined && Date.now() - closedSeenAt >= CLOSED_RETENTION_S * 1000) {
        this.known.delete(shellId);
      }
    }
  }

  private entry(shellId: number): ShellListEntry {
    const { startedAt, closed } = this.known.get(shellId)!;
    return {
      shellId,
      status: closed ? 'closed' : this.transport.isConnected ? 'running' : 'reconnecting',
      startedAt: startedAt.toISOString(),
      attached: this.attachments.has(shellId),
    };
  }

  private setMayHaveShells(value: boolean): void {
    if (this.mayHaveShells === value) return;
    this.mayHaveShells = value;
    this.onShellsChanged(value);
  }

  private check(shellId: number, { code, stderr }: { code: number | null; stderr: string }): void {
    if (code === 0) return;
    if (code === EXIT_NOT_FOUND) {
      this.known.delete(shellId);
      throw new ShellError(`Shell ${shellId} not found`);
    }
    if (code === EXIT_CLOSED) throw new ShellError(`Shell ${shellId} is closed`);
    throw new ShellError(remoteFailure(code, stderr));
  }
}

function parsePaneState(state: string): { closed: boolean; exitCode?: number } {
  const [dead, status] = state.trim().split(' ');
  return { closed: dead === '1', ...(status ? { exitCode: Number(status) } : {}) };
}

function remoteFailure(code: number | null, stderr: string): string {
  if (code === 127) return 'tmux is not available on this runtime.';
  return `tmux failed on the runtime (${code ?? 'killed'}): ${stderr.trim() || 'no details'}`;
}
