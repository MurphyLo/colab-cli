#!/usr/bin/env node

import net from 'net';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { randomUUID, UUID } from 'crypto';
import { AuthManager } from '../auth/auth-manager.js';
import { AuthType } from '../colab/api.js';
import { ColabClient, ColabRequestError } from '../colab/client.js';
import { KernelConnection, type ExecutionRecovery, type KernelOutput } from '../jupyter/kernel-connection.js';
import { ConnectionRefresher } from '../runtime/connection-refresher.js';
import { getStoredServer, removeStoredServer, updateServerHasShells } from '../runtime/storage.js';
import { formatRuntimeReleasedMessage } from '../runtime/release-detection.js';
import { COLAB_API_DOMAIN, COLAB_GAPI_DOMAIN, COLAB_PUBLIC_API_DOMAIN, CONFIG_DIR } from '../config.js';
import type { ClientMessage, ServerMessage } from './protocol.js';
import { encode } from './protocol.js';
import { ExecutionStore } from './execution-store.js';
import { ShellError, ShellManager } from '../terminal/shell-manager.js';
import { SshConnection } from '../terminal/ssh-connection.js';
import { ForwardSession } from '../port-forward/session.js';
import { getTlsCredentials } from '../port-forward/tls.js';

const serverId = process.argv[2] as UUID;
if (!serverId) {
  console.error('Usage: server.js <server-id>');
  process.exit(1);
}

const SOCKET_PATH = path.join(CONFIG_DIR, `daemon-${serverId}.sock`);
const PID_FILE = path.join(CONFIG_DIR, `daemon-${serverId}.pid`);

function cleanupFiles() {
  // Only remove files we actually own. If another daemon has taken over the
  // socket (e.g. we lost a startup race and are exiting), leave its files
  // intact instead of deleting them out from under it.
  let ownedByUs = false;
  try {
    const storedPid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
    ownedByUs = storedPid === process.pid;
  } catch {
    return;
  }
  if (!ownedByUs) return;
  try { fs.unlinkSync(SOCKET_PATH); } catch {}
  try { fs.unlinkSync(PID_FILE); } catch {}
}

function isSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = net.connect(socketPath, () => {
      client.destroy();
      resolve(true);
    });
    client.on('error', () => resolve(false));
  });
}

/**
 * Claim the daemon's Unix socket. If another daemon is already listening, exit
 * cleanly. If the socket file is stale (nothing is listening), remove it and
 * retry. This atomic helper replaces the legacy isSocketAlive → unlink →
 * listen dance, which had a race window where two concurrent daemons could
 * both conclude the socket was stale and both try to listen.
 */
async function claimSocket(server: net.Server, socketPath: string): Promise<void> {
  const doListen = () => new Promise<void>((resolve, reject) => {
    const onError = (err: unknown) => reject(err);
    server.once('error', onError);
    server.listen(socketPath, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

  try {
    await doListen();
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
  }

  if (await isSocketAlive(socketPath)) {
    console.log('Another daemon is already serving, exiting');
    process.exit(0);
  }

  try { fs.unlinkSync(socketPath); } catch {}
  await doListen();
}

interface ActiveExecution {
  execId: number;
  attachedSocket?: net.Socket;
  attachedOutputCount?: number;
  pendingAuthRequests: Map<string, (error?: string) => void>;
  stdinSendInFlight?: boolean;
  pendingStdinResolve?: (value: string | undefined) => void;
  /** Resolves when background auth polling is interrupted. */
  pendingAuthInterruptResolve?: () => void;
}

const MAX_CONCURRENT_PORT_FORWARDS = 20;

const AUTH_POLL_INTERVAL_MS = 5_000;
const AUTH_POLL_TIMEOUT_MS = 120_000;

async function main() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });

  // Fast exit if a peer daemon is already live — skip the rest of startup.
  // The authoritative claim happens below via claimSocket once the server
  // instance is built.
  if (await isSocketAlive(SOCKET_PATH)) {
    console.log('Another daemon is already serving, exiting');
    process.exit(0);
  }

  // Initialize auth
  const authManager = new AuthManager();
  await authManager.initialize();
  if (!authManager.isLoggedIn()) {
    console.error('Not logged in');
    process.exit(1);
  }

  // Load server info
  const server = getStoredServer(serverId);
  if (!server) {
    console.error('Server not found:', serverId);
    process.exit(1);
  }

  // Create colab client
  const colabClient = new ColabClient(
    new URL(COLAB_API_DOMAIN),
    new URL(COLAB_GAPI_DOMAIN),
    new URL(COLAB_PUBLIC_API_DOMAIN),
    () => authManager.getAccessToken(),
    () => authManager.logout(),
  );

  // Own the IPC socket before reading or modifying execution checkpoints.
  // A losing startup must never adopt the same session and consume its replay.
  let dispatchClient: ((socket: net.Socket) => void) | undefined;
  const queuedClients: net.Socket[] = [];
  const socketServer = net.createServer(socket => {
    if (dispatchClient) dispatchClient(socket);
    else queuedClients.push(socket);
  });
  await claimSocket(socketServer, SOCKET_PATH);
  fs.chmodSync(SOCKET_PATH, 0o600);
  fs.writeFileSync(PID_FILE, String(process.pid));

  const store = new ExecutionStore(serverId);
  const execState: { activeExecution?: ActiveExecution } = {};
  const recovering = store.recoverable();
  if (recovering) {
    execState.activeExecution = { execId: recovering.id, pendingAuthRequests: new Map() };
  }
  const forwardState: {
    sessions: Map<number, ForwardSession>;
    nextId: number;
  } = { sessions: new Map(), nextId: 1 };
  let shuttingDown = false;
  let runtimeReleaseHandled = false;

  const shutdown = (runtimeReleasedMessage?: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    if (runtimeReleasedMessage) {
      removeStoredServer(server.id);

      const active = execState.activeExecution;
      if (active) {
        store.fail(active.execId, runtimeReleasedMessage);
        if (active.pendingStdinResolve) {
          active.pendingStdinResolve(undefined);
          active.pendingStdinResolve = undefined;
        }
        if (active.pendingAuthInterruptResolve) {
          active.pendingAuthInterruptResolve();
          active.pendingAuthInterruptResolve = undefined;
        }
        for (const resolve of active.pendingAuthRequests.values()) {
          resolve(runtimeReleasedMessage);
        }
        active.pendingAuthRequests.clear();
        if (active.attachedSocket && !active.attachedSocket.destroyed) {
          active.attachedSocket.end(encode({ type: 'exec_error', message: runtimeReleasedMessage }));
        }
        execState.activeExecution = undefined;
      }
    }

    console.log('Shutting down daemon');
    shells.close(runtimeReleasedMessage ?? 'the daemon stopped');
    for (const session of forwardState.sessions.values()) {
      session.close().catch(() => {});
    }
    forwardState.sessions.clear();
    kernel.close();
    refresher.stop();
    socketServer?.close();
    cleanupFiles();
    process.exit(0);
  };

  const handleRuntimeReleased = (error: ColabRequestError): void => {
    if (runtimeReleaseHandled || shuttingDown) return;
    runtimeReleaseHandled = true;
    console.error(
      `Runtime release detected: endpoint=${server.endpoint} status=${error.status}`,
    );
    shutdown(formatRuntimeReleasedMessage(server.endpoint));
  };

  const refresher = new ConnectionRefresher(
    colabClient,
    server.id,
    server.endpoint,
    server.token,
    server.proxyUrl,
    server.tokenExpiry,
    handleRuntimeReleased,
  );

  // Connects when a shell is first used, not before.
  const shells = new ShellManager(server.hasShells ?? false, (hasShells) =>
    updateServerHasShells(server.id, hasShells),
  );
  shells.use(new SshConnection(() => refresher.proxyUrl, () => refresher.token, shells));

  const propagateCredentialsOrThrow = async (authType: AuthType): Promise<void> => {
    const result = await colabClient.propagateCredentials(server.endpoint, {
      authType,
      dryRun: false,
    });
    if (!result.success) {
      throw new Error(`[${authType}] Credentials propagation unsuccessful`);
    }
  };

  const tryPropagateCredentialsForPolling = async (authType: AuthType): Promise<boolean> => {
    try {
      const result = await colabClient.propagateCredentials(server.endpoint, {
        authType,
        dryRun: false,
      });
      return result.success;
    } catch (err) {
      // During polling, treat 4xx responses as "authorization not ready yet"
      // and keep waiting; surface transport and server failures immediately.
      if (err instanceof ColabRequestError && err.status >= 400 && err.status < 500) {
        return false;
      }
      throw err;
    }
  };

  const requestEphemeralAuth = async (authType: AuthType): Promise<void> => {
    const active = execState.activeExecution;
    if (!active) {
      throw new Error('No active execution for auth');
    }

    // Pre-compute auth state so we can (a) auto-propagate when credentials
    // are already available and (b) surface the auth URL to non-interactive
    // callers such as `exec attach --no-wait` and `exec list`.
    let authUrl: string | undefined;
    try {
      const dryRun = await colabClient.propagateCredentials(server.endpoint, {
        authType,
        dryRun: true,
      });
      if (dryRun.success) {
        // Credentials already available — propagate directly, no user action.
        await propagateCredentialsOrThrow(authType);
        return;
      }
      if (!dryRun.unauthorizedRedirectUri) {
        throw new Error(
          `[${authType}] Credentials propagation dry run returned unexpected results: ${JSON.stringify(dryRun)}`,
        );
      }
      authUrl = dryRun.unauthorizedRedirectUri;
    } catch (err) {
      console.error('dryRun pre-check failed:', err);
    }

    // No attached socket (background exec) — store the URL and poll every 5s
    // with dryRun=false until propagation succeeds.
    if (!active.attachedSocket || active.attachedSocket.destroyed) {
      if (!authUrl) {
        throw new Error(`[${authType}] No authorization URL available for background auth`);
      }
      store.setPendingAuth(active.execId, authType, authUrl);
      const interrupted = new Promise<'interrupted'>((resolve) => {
        active.pendingAuthInterruptResolve = () => resolve('interrupted');
      });
      try {
        const deadline = Date.now() + AUTH_POLL_TIMEOUT_MS;
        while (true) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error('Authorization timed out');
          }

          const tick = new Promise<'tick'>((resolve) => {
            setTimeout(() => resolve('tick'), Math.min(AUTH_POLL_INTERVAL_MS, remaining));
          });
          const wakeReason = await Promise.race([tick, interrupted]);
          if (wakeReason === 'interrupted') {
            throw new Error('Authorization interrupted');
          }

          if (await tryPropagateCredentialsForPolling(authType)) {
            return;
          }
        }
      } finally {
        active.pendingAuthInterruptResolve = undefined;
        store.clearPendingAuth(active.execId);
      }
    }

    // Socket is now available — proceed with normal auth flow
    const requestId = randomUUID();
    const result = await new Promise<string | undefined>((resolve) => {
      active.pendingAuthRequests.set(requestId, resolve);
      if (active.attachedSocket!.destroyed) {
        active.pendingAuthRequests.delete(requestId);
        resolve('CLI session closed before authorization completed');
        return;
      }
      active.attachedSocket!.write(
        encode({ type: 'auth_required', requestId, authType }),
      );
    });

    if (result) {
      throw new Error(result);
    }
  };

  // Create kernel (connect later, after socket is listening)
  const kernel = new KernelConnection(
    () => refresher.proxyUrl,
    () => refresher.token,
    colabClient,
    server.endpoint,
    server.kernelName ?? 'python3',
    requestEphemeralAuth,
  );

  // Begin kernel connection (may be slow on cold-start GPU runtimes). Kernel
  // failure does NOT take down the daemon — shell, port-forward, and kernel
  // restarts must remain available even when the Jupyter WebSocket times out.
  // Each exec awaits kernel.ensureReady(), which retries after a failed attempt.
  console.log('Connecting to kernel...');
  if (recovering) {
    console.log('Restoring kernel execution');
  } else {
    kernel.ensureReady().then(
      () => console.log('Kernel connected'),
      (err) => console.error('Kernel connection failed:', err instanceof Error ? err.message : err),
    );
  }

  /** Run execution and route outputs to store + attached socket. */
  async function runExecution(execId: number, code: string, recovery?: ExecutionRecovery): Promise<void> {
    try {
      if (!recovery) await kernel.ensureReady();
      if (!recovery && !kernel.isConnected) {
        const message = kernel.isReconnecting
          ? 'Kernel WebSocket is reconnecting, retry in a few seconds.'
          : 'Kernel WebSocket is disconnected. No code was submitted; retry after the connection is restored.';
        store.fail(execId, message);
        const active = execState.activeExecution;
        if (active?.execId === execId && active.attachedSocket && !active.attachedSocket.destroyed) {
          active.attachedSocket.write(encode({ type: 'exec_error', message }));
        }
        return;
      }
      const outputCounts = new WeakMap<KernelOutput, number>();
      const checkpoint = (state: ExecutionRecovery, output?: KernelOutput) => {
        const stored = store.checkpoint(execId, state, output);
        if (stored && stored.type !== 'input_request') {
          outputCounts.set(stored, store.get(execId)!.outputCount);
        }
        return stored;
      };
      const outputs = recovery
        ? kernel.resume(recovery, checkpoint)
        : await kernel.execute(code, checkpoint);
      for await (const output of outputs) {
        const active = execState.activeExecution;
        if (output.type === 'input_request') {
          if (!store.get(execId)?.recovery?.pendingInput) continue;
          store.setPendingInput(execId, output.prompt, output.password);
          if (active?.execId === execId && active.attachedSocket && !active.attachedSocket.destroyed) {
            // Forward stdin request to attached client
            active.attachedSocket.write(
              encode({ type: 'input_request', prompt: output.prompt, password: output.password }),
            );
          }
          if (active?.execId === execId) {
            active.pendingStdinResolve = () => {
              active.pendingStdinResolve = undefined;
              if (!store.get(execId)?.recovery?.journal) store.clearPendingInput(execId);
            };
          }
          // Keep draining: replay may contain completion after an old prompt
          // (for example another client interrupted while the daemon was down).
          continue;
        }
        // Kernel checkpoints outputs synchronously before yielding, so a restart
        // cannot lose queued output while this consumer waits for stdin.
        const stored = output;
        if (active?.execId === execId && active.attachedSocket && !active.attachedSocket.destroyed) {
          const count = outputCounts.get(output)!;
          if (count > (active.attachedOutputCount ?? 0)) {
            active.attachedSocket.write(encode({ type: 'output', output: stored }));
            active.attachedOutputCount = count;
          }
        }
      }
      store.complete(execId);
      void kernel.cleanupJournal(store.get(execId)?.recovery);
      const active = execState.activeExecution;
      if (active?.execId === execId && active.attachedSocket && !active.attachedSocket.destroyed) {
        active.attachedSocket.write(encode({ type: 'exec_done' }));
      }
    } catch (err) {
      if (shuttingDown) return; // normal shutdown leaves the request adoptable
      const message = err instanceof Error ? err.message : String(err);
      store.fail(execId, message);
      const active = execState.activeExecution;
      if (active?.execId === execId && active.attachedSocket && !active.attachedSocket.destroyed) {
        active.attachedSocket.write(encode({ type: 'exec_error', message }));
      }
    } finally {
      if (execState.activeExecution?.execId === execId) {
        execState.activeExecution = undefined;
      }
    }
  }

  // Start Unix socket server early so CLI detects daemon quickly
  dispatchClient = (socket) =>
    handleClient(
      socket,
      kernel,
      execState,
      store,
      runExecution,
      shells,
      forwardState,
      colabClient,
      server.endpoint,
    );
  for (const socket of queuedClients) dispatchClient(socket);
  if (recovering) void runExecution(recovering.id, recovering.code, recovering.recovery);
  console.log('Daemon ready on', SOCKET_PATH);

  process.on('SIGTERM', () => shutdown());
  process.on('SIGINT', () => shutdown());
  refresher.start();

  // The daemon stays alive as long as the socket server runs. Kernel failure
  // is handled per-exec via `kernel.ensureReady()` in runExecution; shell and
  // port-forward sessions are independent of kernel state.
}

function handleClient(
  socket: net.Socket,
  kernel: KernelConnection,
  execState: {
    activeExecution?: ActiveExecution;
  },
  store: ExecutionStore,
  runExecution: (execId: number, code: string) => Promise<void>,
  shells: ShellManager,
  forwardState: {
    sessions: Map<number, ForwardSession>;
    nextId: number;
  },
  colabClient: ColabClient,
  endpoint: string,
) {
  const send = (msg: ServerMessage) => {
    if (!socket.destroyed) socket.write(encode(msg));
  };

  const shellNotice = (message: string) => send({ type: 'shell_notice', message });
  const clientGone = new AbortController();
  const shellCaller = { notice: shellNotice, signal: clientGone.signal };
  const shellViewer = {
    shellId: 0,
    output(data: string) { send({ type: 'shell_output', shellId: this.shellId, data }); },
    notice: shellNotice,
    closed(reason: string) { send({ type: 'shell_closed', shellId: this.shellId, reason }); },
  };
  const shellRequest = async (request: () => Promise<void>): Promise<void> => {
    try {
      await request();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof ShellError ? err.code : undefined;
      send({ type: 'shell_error', message, ...(code ? { code } : {}) });
    }
  };

  const deliverStdin = async (active: ActiveExecution, value: string) => {
    const resolve = active.pendingStdinResolve;
    if (!resolve || active.stdinSendInFlight) throw new Error('Execution is not waiting for another input');
    active.stdinSendInFlight = true;
    try {
      await kernel.sendStdinReply(value);
      if (active.pendingStdinResolve === resolve && !store.get(active.execId)?.recovery?.pendingInput?.requestId) {
        active.pendingStdinResolve = undefined;
        resolve(value);
      }
    } finally { active.stdinSendInFlight = false; }
  };

  send({ type: 'ready' });

  const rl = readline.createInterface({ input: socket });
  rl.on('error', () => {});
  rl.on('line', async (line) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'exec': {
        if (execState.activeExecution) {
          const busyId = execState.activeExecution.execId;
          send({
            type: 'exec_error',
            message:
              `Daemon is already executing code for another session (exec ${busyId}). ` +
              `Interrupt it with \`colab exec send ${busyId} --interrupt\` or wait for it to finish.`,
          });
          return;
        }

        const execId = store.create(msg.code, msg.outputDir);

        if (msg.background) {
          // Background mode: return exec ID immediately, run without awaiting
          execState.activeExecution = {
            execId,
            pendingAuthRequests: new Map(),
          };
          send({ type: 'exec_started', execId });
          // Fire-and-forget — execution continues after client disconnects
          runExecution(execId, msg.code).catch((err) => {
            console.error('Background execution error:', err);
          });
        } else {
          // Foreground mode: attach this socket and await completion
          execState.activeExecution = {
            execId,
            attachedSocket: socket,
            pendingAuthRequests: new Map(),
          };
          await runExecution(execId, msg.code);
        }
        break;
      }

      case 'exec_attach': {
        const exec = store.get(msg.execId);
        if (!exec) {
          send({ type: 'exec_error', message: `Execution ${msg.execId} not found` });
          return;
        }

        if (msg.noWait) {
          // Snapshot mode: send batch of outputs and return
          const outputs = store.getOutputs(msg.execId, msg.tail);
          send({
            type: 'exec_attach_batch',
            execId: msg.execId,
            outputs,
            status: exec.status,
            ...(exec.pendingInput ? { pendingInput: exec.pendingInput } : {}),
            ...(exec.pendingAuth ? { pendingAuth: exec.pendingAuth } : {}),
          });
        } else {
          // Streaming mode: replay buffered outputs then attach for live
          for (const output of exec.outputs) {
            send({ type: 'output', output });
          }

          if (exec.status === 'done') {
            send({ type: 'exec_done' });
            return;
          }
          if (exec.status === 'error' || exec.status === 'crashed') {
            send({ type: 'exec_error', message: exec.errorMessage ?? 'Unknown error' });
            return;
          }

          // Still running — attach this socket for live output
          const active = execState.activeExecution;
          if (active && active.execId === msg.execId) {
            active.attachedSocket = socket;
            active.attachedOutputCount = exec.outputCount;
            // If there's a pending stdin request, forward it immediately
            if (exec.pendingInput) {
              send({
                type: 'input_request',
                prompt: exec.pendingInput.prompt,
                password: exec.pendingInput.password,
              });
            }
            // Surface the current auth URL on streaming attach so users don't
            // have to switch to --no-wait just to retrieve it.
            if (exec.pendingAuth?.authUrl) {
              send({
                type: 'output',
                output: {
                  type: 'stream',
                  name: 'stderr',
                  text:
                    '[waiting for authorization — visit the URL below; execution will resume automatically after authorization completes]\n' +
                    `[auth url: ${exec.pendingAuth.authUrl}]\n`,
                },
              });
            }
          }
        }
        break;
      }

      case 'exec_list': {
        send({ type: 'exec_list_result', executions: store.list() });
        break;
      }

      case 'exec_send': {
        const active = execState.activeExecution;
        if (!active || active.execId !== msg.execId) {
          send({ type: 'exec_error', message: `Execution ${msg.execId} is not currently running` });
          return;
        }
        if (msg.interrupt) {
          try {
            await kernel.interrupt();
          } catch (err) {
            send({
              type: 'exec_error',
              message: `Interrupt failed: ${err instanceof Error ? err.message : String(err)}`,
            });
            return;
          }
          if (active.pendingStdinResolve) {
            active.pendingStdinResolve(undefined);
            active.pendingStdinResolve = undefined;
          }
          send({ type: 'exec_send_ack', execId: msg.execId });
        } else if (msg.stdin !== undefined) {
          if (!active.pendingStdinResolve) {
            send({
              type: 'exec_error',
              message: `Execution ${msg.execId} is not waiting for input`,
            });
            return;
          }
          try { await deliverStdin(active, msg.stdin); } catch (err) {
            send({ type: 'exec_error', message: String(err) });
            return;
          }
          send({ type: 'exec_send_ack', execId: msg.execId });
        }
        break;
      }

      case 'exec_clear': {
        const count = store.clear(msg.execId);
        send({ type: 'exec_clear_result', count });
        break;
      }

      case 'auth_response': {
        const active = execState.activeExecution;
        const resolve = active?.pendingAuthRequests.get(msg.requestId);
        if (!resolve) return;
        active!.pendingAuthRequests.delete(msg.requestId);
        resolve(msg.error);
        break;
      }
      case 'stdin_reply': {
        const active = execState.activeExecution;
        if (active?.pendingStdinResolve) {
          try { await deliverStdin(active, msg.value); } catch (err) {
            send({ type: 'exec_error', message: String(err) });
            return;
          }
        }
        break;
      }
      case 'interrupt':
        kernel.interrupt().catch((err) => {
          console.error('Interrupt failed:', err instanceof Error ? err.message : err);
        });
        if (execState.activeExecution?.pendingStdinResolve) {
          execState.activeExecution.pendingStdinResolve(undefined);
          execState.activeExecution.pendingStdinResolve = undefined;
        }
        if (execState.activeExecution?.pendingAuthInterruptResolve) {
          execState.activeExecution.pendingAuthInterruptResolve();
          execState.activeExecution.pendingAuthInterruptResolve = undefined;
        }
        break;
      case 'restart':
        try {
          await kernel.restartKernel();
          send({ type: 'restarted' });
        } catch (err) {
          send({
            type: 'restart_error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case 'shutdown':
        socket.end();
        process.kill(process.pid, 'SIGTERM');
        break;

      // ── Shell session handlers ──

      case 'shell_open':
        await shellRequest(async () => {
          await shells.open(msg.shellId, msg.cols, msg.rows, shellCaller);
          send({ type: 'shell_opened', shellId: msg.shellId });
        });
        break;

      case 'shell_attach':
        await shellRequest(async () => {
          if (msg.noWait) {
            const snapshot = await shells.snapshot(msg.shellId, msg.tail, shellCaller);
            send({ type: 'shell_attach_batch', shellId: msg.shellId, ...snapshot });
          } else {
            shellViewer.shellId = msg.shellId;
            await shells.attach(msg.shellId, msg.cols, msg.rows, shellViewer);
          }
        });
        break;

      case 'shell_input':
        shells.input(msg.shellId, shellViewer, msg.data);
        break;

      case 'shell_resize':
        shells.resize(msg.shellId, shellViewer, msg.cols, msg.rows);
        break;

      case 'shell_detach':
        shells.detach(shellViewer);
        break;

      case 'shell_list':
        await shellRequest(async () => {
          let entries;
          if (msg.shellId === undefined) entries = await shells.list(shellCaller);
          else {
            const entry = await shells.find(msg.shellId, shellCaller);
            entries = entry ? [entry] : [];
          }
          send({ type: 'shell_list_result', shells: entries });
        });
        break;

      case 'shell_send':
        await shellRequest(async () => {
          await shells.send(msg.shellId, msg.data, shellCaller);
          send({ type: 'shell_send_ack', shellId: msg.shellId });
        });
        break;

      // ── Port-forward handlers ──

      case 'port_forward_create': {
        if (forwardState.sessions.size >= MAX_CONCURRENT_PORT_FORWARDS) {
          send({
            type: 'port_forward_error',
            message: `Maximum concurrent port forwards (${MAX_CONCURRENT_PORT_FORWARDS}) reached`,
          });
          return;
        }
        const id = forwardState.nextId++;
        try {
          const tlsCreds = msg.tls ? await getTlsCredentials() : undefined;
          const session = await ForwardSession.open(
            id,
            msg.localHost,
            msg.localPort,
            msg.remotePort,
            colabClient,
            endpoint,
            tlsCreds,
          );
          forwardState.sessions.set(id, session);
          send({
            type: 'port_forward_created',
            id,
            localHost: session.localHost,
            localPort: session.localPort,
            remotePort: session.remotePort,
            proxyUrl: session.proxyUrl,
            tls: session.tls,
          });
          console.log(
            `Port forward ${id}: ${session.localHost}:${session.localPort} → remote ${session.remotePort}`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          send({ type: 'port_forward_error', message });
        }
        break;
      }

      case 'port_forward_list': {
        const sessions = Array.from(forwardState.sessions.values()).map((s) => ({
          id: s.id,
          localHost: s.localHost,
          localPort: s.localPort,
          remotePort: s.remotePort,
          startedAt: s.startedAt.toISOString(),
          proxyUrl: s.proxyUrl,
          tls: s.tls,
        }));
        send({ type: 'port_forward_list_result', sessions });
        break;
      }

      case 'port_forward_close': {
        const targets: ForwardSession[] = [];
        if (msg.all) {
          targets.push(...forwardState.sessions.values());
        } else if (msg.id !== undefined) {
          const session = forwardState.sessions.get(msg.id);
          if (!session) {
            send({ type: 'port_forward_error', message: `Port forward ${msg.id} not found` });
            return;
          }
          targets.push(session);
        } else {
          send({ type: 'port_forward_error', message: 'Must specify id or all' });
          return;
        }
        const ids: number[] = [];
        for (const session of targets) {
          try {
            await session.close();
          } catch (err) {
            console.error(`Port forward ${session.id} close error:`, err);
          }
          forwardState.sessions.delete(session.id);
          ids.push(session.id);
        }
        send({ type: 'port_forward_closed', ids });
        break;
      }
    }
  });

  socket.on('error', () => {});
  socket.on('close', () => {
    const active = execState.activeExecution;
    if (active && active.attachedSocket === socket) {
      // Detach socket but do NOT stop execution
      for (const resolve of active.pendingAuthRequests.values()) {
        resolve('CLI session closed before authorization completed');
      }
      active.pendingAuthRequests.clear();
      // Keep pending stdin so a later attach or exec send can answer it.
      // Detach the socket but keep the execution running in the daemon.
      active.attachedSocket = undefined;
    }
    clientGone.abort();
    shells.detach(shellViewer);
    rl.close();
  });
}

main().catch((err) => {
  console.error('Daemon failed:', err);
  cleanupFiles();
  process.exit(1);
});
