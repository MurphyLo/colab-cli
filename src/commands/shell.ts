import fs from 'fs';
import path from 'path';
import { DaemonClient, ShellRequestError } from '../daemon/client.js';
import { isDaemonRunning } from '../daemon/lifecycle.js';
import { RuntimeManager } from '../runtime/runtime-manager.js';
import { listStoredServers } from '../runtime/storage.js';
import { createSpinner } from '../output/json-output.js';
import { CONFIG_DIR, SHELL_COUNTER_FILE } from '../config.js';

/** Signal name → raw byte mapping. */
const SIGNAL_MAP: Record<string, string> = {
  INT: '\x03',
  ETX: '\x03',
  EOF: '\x04',
  TSTP: '\x1a',
  SUSP: '\x1a',
  QUIT: '\x1c',
};

/**
 * Resolve `--data` escape sequences (e.g. `\n`, `\x03`) to actual characters.
 */
function unescapeData(raw: string): string {
  return raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  ).replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\\/g, '\\');
}

const SHELL_LOCK_PATH = path.join(CONFIG_DIR, 'shell-id.lock');

async function allocateShellId(): Promise<number> {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const maxWait = 5_000;
  const start = Date.now();
  while (Date.now() - start < maxWait) {
    try {
      fs.mkdirSync(SHELL_LOCK_PATH);
      try {
        let nextId = 1;
        try {
          nextId = parseInt(fs.readFileSync(SHELL_COUNTER_FILE, 'utf-8').trim(), 10) || 1;
        } catch {}
        fs.writeFileSync(SHELL_COUNTER_FILE, String(nextId + 1), { mode: 0o600 });
        return nextId;
      } finally {
        try { fs.rmSync(SHELL_LOCK_PATH, { recursive: true }); } catch {}
      }
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(SHELL_LOCK_PATH).mtimeMs > 10_000) {
          try { fs.rmSync(SHELL_LOCK_PATH, { recursive: true }); } catch {}
          continue;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 50));
    }
  }
  throw new Error('Failed to allocate shell ID: lock timeout');
}

const noticeToStderr = (message: string) => console.error(message);

/**
 * Connects to the daemons of the runtimes that may have shells, starting them
 * if need be: shells outlive the daemon. Failures are left to the caller.
 */
async function withShellDaemons<T>(
  use: (client: DaemonClient, endpoint: string) => Promise<T>,
): Promise<PromiseSettledResult<T>[]> {
  const servers = listStoredServers();
  const candidates = await Promise.all(
    // Daemons from before shells were recorded know theirs without a record.
    servers.map(async (server) => server.hasShells || (await isDaemonRunning(server.id))),
  );
  return Promise.allSettled(
    servers
      .filter((_, index) => candidates[index])
      .map(async (server) => {
        const client = new DaemonClient();
        try {
          await client.connect(server.id);
          return await use(client, server.endpoint);
        } catch (err) {
          client.close();
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(`${server.endpoint}: ${message}`);
        }
      }),
  );
}

function reportFailures(results: PromiseSettledResult<unknown>[]): void {
  for (const result of results) {
    if (result.status === 'rejected') console.error((result.reason as Error).message);
  }
}

async function findShellDaemon(shellId: number): Promise<DaemonClient> {
  if (!Number.isSafeInteger(shellId) || shellId < 1) throw new Error('Shell ID must be a number');
  const results = await withShellDaemons(async (client) => {
    const found = (await client.shellList(shellId, noticeToStderr)).some((s) => s.shellId === shellId);
    if (!found) client.close();
    return found ? client : undefined;
  });
  let owner: DaemonClient | undefined;
  for (const result of results) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    if (owner) result.value.close();
    else owner = result.value;
  }
  if (owner) return owner;
  reportFailures(results);
  throw new Error(`Shell ${shellId} not found`);
}

export async function shellCommand(
  runtimeManager: RuntimeManager,
  options: {
    endpoint?: string;
    background?: boolean;
  },
): Promise<void> {
  if (!options.background) requireTerminal();
  const server = await runtimeManager.resolveTarget(options.endpoint);

  const spinner = createSpinner('Connecting to shell...').start();
  const client = new DaemonClient();
  let shellId: number;
  try {
    await client.connect(server.id);
    shellId = await openShell(client, (message) => { spinner.text = message; });
    spinner.stop();
  } catch (err) {
    spinner.fail('Failed to open shell');
    client.close();
    throw err;
  }

  if (options.background) {
    // Background mode: print shell ID and exit
    console.log(shellId);
    client.close();
    return;
  }

  await runShellSession(client, shellId);
}

async function openShell(client: DaemonClient, onNotice: (message: string) => void): Promise<number> {
  while (true) {
    const shellId = await allocateShellId();
    try {
      await client.shellOpen(process.stdout.columns || 80, process.stdout.rows || 24, shellId, onNotice);
      return shellId;
    } catch (err) {
      // Taken by a colab-cli elsewhere, which counts its own IDs.
      if (!(err instanceof ShellRequestError && err.code === 'id_in_use')) throw err;
    }
  }
}

export async function shellAttachCommand(
  shellId: number,
  options: {
    noWait?: boolean;
    tail?: number;
  },
): Promise<void> {
  if (!options.noWait && options.tail === undefined) {
    requireTerminal();
    await runShellSession(await findShellDaemon(shellId), shellId);
    return;
  }

  const client = await findShellDaemon(shellId);
  try {
    const { buffered, status, exitCode } = await client.shellSnapshot(shellId, options.tail, noticeToStderr);
    if (buffered) process.stdout.write(`${buffered}\n`);
    console.error(`[status: ${status}${exitCode !== undefined ? `, exit code: ${exitCode}` : ''}]`);
  } finally {
    client.close();
  }
}

export async function shellListCommand(): Promise<void> {
  const results = await withShellDaemons(async (client, endpoint) => {
    const shells = await client.shellList(undefined, (message) => noticeToStderr(`${endpoint}: ${message}`));
    client.close();
    return shells.map((shell) => ({ ...shell, endpoint }));
  });
  reportFailures(results);
  const allShells = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));

  if (allShells.length === 0) {
    console.log('No shell sessions.');
    return;
  }

  allShells.sort((a, b) => a.shellId - b.shellId);

  const header = 'ID\tENDPOINT\tSTATUS\tSTARTED\t\t\t\tATTACHED';
  console.log(header);
  for (const s of allShells) {
    const started = new Date(s.startedAt).toLocaleString();
    console.log(`${s.shellId}\t${s.endpoint}\t${s.status}\t${started}\t${s.attached ? 'yes' : 'no'}`);
  }
}

/**
 * Read all of stdin into a string (for piped / heredoc input).
 */
function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

export async function shellSendCommand(
  shellId: number,
  options: {
    data?: string;
    signal?: string;
  },
): Promise<void> {
  if (options.data !== undefined && options.signal) {
    console.error('--data and --signal are mutually exclusive');
    process.exit(1);
  }

  let data: string;
  if (options.signal) {
    const sigName = options.signal.toUpperCase();
    const byte = SIGNAL_MAP[sigName];
    if (!byte) {
      console.error(`Unknown signal: ${options.signal}. Supported: ${Object.keys(SIGNAL_MAP).join(', ')}`);
      process.exit(1);
    }
    data = byte;
  } else if (options.data !== undefined) {
    data = unescapeData(options.data);
  } else if (!process.stdin.isTTY) {
    data = await readStdin();
  } else {
    console.error('Provide --data <value>, --signal <name>, or pipe data via stdin');
    process.exit(1);
  }

  const client = await findShellDaemon(shellId);

  try {
    await client.shellSend(shellId, data, noticeToStderr);
  } finally {
    client.close();
  }
}

function requireTerminal(): void {
  if (process.stdin.isTTY) return;
  console.error('Shell requires a TTY. Use -b for background mode in non-TTY environments.');
  process.exit(1);
}

/** Attaches the local terminal, in raw mode, to a shell. */
async function runShellSession(client: DaemonClient, shellId: number): Promise<void> {
  const stdin = process.stdin;
  const stdout = process.stdout;

  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');

  const DETACH_CHAR = '\x1c'; // Ctrl+\

  let cleanedUp = false;
  let detached = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    stdin.removeListener('data', onData);
    process.removeListener('SIGWINCH', onResize);
    stdin.setRawMode(wasRaw);
    stdin.pause();
  };

  const onData = (data: string) => {
    if (data === DETACH_CHAR) {
      detached = true;
      cleanup();
      console.error(`\r\n[detached from shell ${shellId} — use 'colab shell attach ${shellId}' to resume]`);
      client.shellDetach(shellId);
      client.close();
      return;
    }
    client.shellInput(shellId, data);
  };

  const onResize = () => {
    client.shellResize(shellId, stdout.columns, stdout.rows);
  };

  stdin.on('data', onData);
  process.on('SIGWINCH', onResize);

  try {
    for await (const msg of client.shellAttach(shellId, stdout.columns || 80, stdout.rows || 24)) {
      if (msg.type === 'shell_output') {
        stdout.write(msg.data);
      } else if (msg.type === 'shell_notice') {
        console.error(`\r\n[${msg.message}]`);
      } else {
        console.error(`\r\n[shell ${shellId} closed: ${msg.reason}]`);
      }
    }
  } catch (err) {
    if (!detached) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\r\n[shell connection lost: ${message}]`);
    }
  } finally {
    cleanup();
    client.close();
  }
}
