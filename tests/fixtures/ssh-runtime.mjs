// A stand-in for a runtime's /colab/ssh endpoint. Commands run on this
// machine, against a tmux server of the test's own.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { WebSocketServer, createWebSocketStream } from 'ws';

const PTY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run_on_pty.py');
const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;

export async function sshRuntime(t, { onExec } = {}) {
  // Short: tmux puts its socket here, and socket paths have a length limit.
  const tmp = fs.mkdtempSync('/tmp/colab-ssh-');
  const env = { ...process.env, TMUX_TMPDIR: tmp, HOME: tmp, SHELL: '/bin/bash', PS1: '$ ', LC_ALL: 'en_US.UTF-8' };
  delete env.TMUX;
  const runtime = {
    refuse: undefined, requests: [], commands: [], peak: 0, channels: 0, peakChannels: 0,
    /** Cuts the network. */
    drop() { for (const ws of wss.clients) ws.terminate(); },
  };
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    runtime.requests.push(req);
    const status = runtime.refuse ?? (wss.clients.size > 0 ? 429 : undefined);
    if (status) {
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      runtime.peak = Math.max(runtime.peak, wss.clients.size);
      const stream = createWebSocketStream(ws);
      stream.on('error', () => {});
      sshd.injectSocket(stream);
    });
  });
  const sshd = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])));
    let open = 0;
    client.on('session', (accept, reject) => {
      if (open >= 10) return reject();
      open++;
      runtime.peakChannels = Math.max(runtime.peakChannels, open);
      const session = accept();
      let pty;
      session.on('pty', (ok, _no, info) => { pty = info; ok?.(); });
      session.on('window-change', (ok) => ok?.());
      session.on('exec', (ok, _no, { command }) => {
        runtime.commands.push(command);
        const channel = ok();
        channel.on('error', () => {});
        const child = pty
          ? spawn('python3', [PTY, String(pty.cols), String(pty.rows), command], { env })
          : spawn('bash', ['-c', command], { env });
        child.stdin.on('error', () => {});
        channel.pipe(child.stdin);
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        channel.on('close', () => { open--; if (pty) child.stdin.end(); });
        child.on('close', (code) => { try { channel.exit(code ?? 1); channel.end(); } catch {} });
        onExec?.(command, runtime);
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  runtime.url = `http://127.0.0.1:${server.address().port}/`;
  t.after(async () => {
    runtime.drop();
    server.close();
    const kill = spawn('tmux', ['-L', 'colab-cli', 'kill-server'], { env, stdio: 'ignore' });
    await once(kill, 'exit').catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return runtime;
}
