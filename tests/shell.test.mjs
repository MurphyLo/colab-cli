import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import { ConnectionLostError, SshConnection } from '../.test-build/terminal/ssh-connection.js';
import { ShellManager } from '../.test-build/terminal/shell-manager.js';
import { sshRuntime } from './fixtures/ssh-runtime.mjs';

for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
  delete process.env[name]; delete process.env[name.toLowerCase()];
}
const tmux = { skip: spawnSync('tmux', ['-V']).status !== 0 && 'tmux is not installed', timeout: 40_000 };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
  for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await delay(50); }
  assert.fail(`timed out waiting for ${what}`);
}
function connect(t, runtime, mayHaveShells = false) {
  const changes = [];
  const shells = new ShellManager(mayHaveShells, (has) => changes.push(has));
  shells.use(new SshConnection(() => runtime.url, () => 'token', shells));
  t.after(() => shells.close('test ended'));
  return Object.assign(shells, { changes });
}
function viewer() {
  const v = { text: '', notices: [], reason: undefined,
    output(d) { v.text += d; }, notice(m) { v.notices.push(m); }, closed(r) { v.reason = r; } };
  return v;
}
const shows = (shells, id, text) =>
  until(async () => (await shells.snapshot(id)).buffered.includes(text), `"${text}" in shell ${id}`);

test('shells opened at once are separate, over one connection', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  const shells = connect(t, runtime);
  assert.deepEqual(await shells.list(), []);
  assert.equal(runtime.requests.length, 0, 'listing no shells does not connect');

  const ids = [1, 2, 3, 4];
  await Promise.all(ids.map((id) => shells.open(id, 100, 30)));
  await Promise.all(ids.map((id) => shells.send(id, `echo "I am $((${id} * 11)) 中文"\n`)));
  for (const id of ids) {
    await shows(shells, id, `I am ${id * 11} 中文`);
    const { buffered } = await shells.snapshot(id);
    for (const other of ids) if (other !== id) assert.ok(!buffered.includes(`I am ${other * 11}`));
  }
  assert.deepEqual((await shells.list()).map((s) => [s.shellId, s.status, s.attached]), ids.map((id) => [id, 'running', false]));
  assert.equal(runtime.peak, 1);
  assert.equal(runtime.peakChannels, 1);
  const { headers } = runtime.requests[0];
  assert.equal(headers['x-colab-runtime-proxy-token'], 'token');
  assert.match(headers['x-colab-ssh-pubkey'], /^ssh-ed25519 /);
  assert.equal(headers.origin, undefined);
  await assert.rejects(shells.open(2, 80, 24), { code: 'id_in_use' });
});

test('input arrives byte for byte; long lines and --tail', tmux, async (t) => {
  const shells = connect(t, await sshRuntime(t));
  await shells.open(1, 80, 24);
  await shells.send(1, `printf '%s\\n' "a'b\\"c \\$HOME" "$(printf 'L%.0s' {1..200})"\n`);
  await shows(shells, 1, `a'b"c $HOME`);
  await shows(shells, 1, 'L'.repeat(200));
  await shells.send(1, 'sleep 60\n');
  await delay(300);
  await shells.send(1, '\x03');
  await shells.send(1, 'echo "code $?"\n');
  await shows(shells, 1, 'code 130');
  await shells.send(1, 'seq 3000\n');
  await until(async () => /\n2999\n3000\n[^\n]*$/.test((await shells.snapshot(1, 1500)).buffered), 'seq to finish');
  const { buffered } = await shells.snapshot(1, 1500);
  assert.equal(buffered.split('\n').length, 1500);
  assert.equal((await shells.snapshot(1, 2)).buffered.split('\n')[0], '3000');
});

test('a shell that exits is closed and keeps its output and exit code', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  const shells = connect(t, runtime);
  await shells.open(1, 80, 24);
  await shells.open(2, 80, 24);
  const v = viewer();
  await shells.attach(1, 80, 24, v);
  await until(() => v.text.length > 0, 'the first screen');
  shells.input(1, v, 'echo la""st words; exit 7\n');
  await until(() => v.reason, 'the shell to close');
  assert.equal(v.reason, 'exited with code 7');
  const snapshot = await shells.snapshot(1);
  assert.match(snapshot.buffered, /last words/);
  assert.deepEqual([snapshot.status, snapshot.exitCode], ['closed', 7]);
  assert.deepEqual((await shells.list()).map((s) => s.status), ['closed', 'running']);
  await assert.rejects(shells.send(1, 'x'), /Shell 1 is closed/);
  await assert.rejects(shells.send(9, 'x'), /Shell 9 not found/);
  const late = viewer();
  await shells.attach(1, 80, 24, late);
  await until(() => late.reason, 'the closed shell to be reported');
  assert.match(late.text, /last words/);
  assert.equal(late.reason, 'exited with code 7');
});

test('attached shells resume after the connection drops', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  const shells = connect(t, runtime);
  await Promise.all([1, 2, 3, 4].map((id) => shells.open(id, 80, 24)));
  const viewers = [1, 2, 3, 4].map(viewer);
  await Promise.all(viewers.map((v, i) => shells.attach(i + 1, 80, 24, v)));
  shells.input(1, viewers[0], 'for i in $(seq 40); do echo tick$i; sleep 0.1; done\n');
  await until(() => viewers[0].text.includes('tick3'), 'output');

  runtime.refuse = 429;
  runtime.drop();
  await until(() => viewers.every((v) => v.notices.length > 0), 'the notice');
  assert.deepEqual((await shells.list()).map((s) => [s.status, s.attached]), Array(4).fill(['reconnecting', true]));
  await until(() => viewers[0].notices.some((n) => /HTTP 429/.test(n)), 'the reason');
  runtime.refuse = undefined;

  await until(() => viewers[0].text.includes('tick40'), 'output produced while disconnected');
  for (const [i, v] of viewers.entries()) {
    v.text = '';
    await until(() => { shells.input(i + 1, v, `echo "back $((${i + 1} * 11))"\n`); return delay(300).then(() => v.text.includes(`back ${(i + 1) * 11}`)); }, 'input');
    assert.equal(v.reason, undefined);
  }
  assert.equal(runtime.peak, 1);
});

test('while disconnected, the list says so and drops shells that are gone by now', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  const shells = connect(t, runtime);
  await shells.open(1, 80, 24);
  await shells.open(2, 80, 24);
  await shells.send(1, 'exit\n');
  const statuses = async (caller) => (await shells.list(caller)).map((s) => [s.shellId, s.status]);
  await until(async () => (await statuses())[0][1] === 'closed', 'the shell to close');
  const connected = [];
  await statuses({ notice: (m) => connected.push(m) });
  assert.deepEqual(connected, []);

  runtime.refuse = 429;
  runtime.drop();
  await until(() => !shells.transport.isConnected, 'the drop to be noticed');
  const notices = [];
  assert.deepEqual(await statuses({ notice: (m) => notices.push(m) }), [[1, 'closed'], [2, 'reconnecting']]);
  assert.match(notices.join('\n'), /reconnecting[^]*as of .*connection was lost/i);

  // The runtime removes a closed shell after five minutes.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 301_000 });
  assert.deepEqual(await statuses(), [[2, 'reconnecting']]);
});

test('a viewer that leaves while waiting for the connection is not attached later', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  const shells = connect(t, runtime);
  await shells.open(1, 80, 24);
  runtime.refuse = 429;
  runtime.drop();
  await until(() => !shells.transport.isConnected, 'the drop to be noticed');
  const v = viewer();
  const attached = shells.attach(1, 80, 24, v);
  shells.detach(v);
  await attached;
  runtime.refuse = undefined;
  await shells.snapshot(1);
  assert.deepEqual(runtime.commands.filter((c) => c.includes(' attach -d ')), []);
  assert.equal(v.reason, undefined);
});

test('daemon: requests of a client that is gone are not carried out later', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  // Use a short path: Unix domain sockets have a small path length limit.
  const home = fs.mkdtempSync('/tmp/cs-');
  const id = '12345678-1234-4234-8234-123456789012';
  const config = path.join(home, '.config/colab-cli');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'servers.json'), JSON.stringify([{
    id, label: 'test', variant: 'DEFAULT', endpoint: 'test', token: 'test', proxyUrl: runtime.url,
    tokenExpiry: new Date(Date.now() + 3600000), dateAssigned: new Date(),
  }]));
  const child = fork(new URL('./fixtures/daemon-recovery-worker.mjs', import.meta.url), [id], {
    env: { ...process.env, TEST_HOME: home }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  const sockets = [];
  t.after(() => {
    for (const s of sockets) s.destroy();
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  });
  const socketPath = path.join(config, `daemon-${id}.sock`);
  await until(() => fs.existsSync(socketPath), 'the daemon');
  const client = async () => {
    const socket = net.connect(socketPath);
    sockets.push(socket);
    const lines = readline.createInterface({ input: socket })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value);
    assert.equal((await next()).type, 'ready');
    const request = async (msg, reply) => {
      socket.write(JSON.stringify(msg) + '\n');
      for (;;) { const got = await next(); if (got.type === reply) return got; }
    };
    return { socket, request };
  };

  const stays = await client();
  await stays.request({ type: 'shell_open', cols: 80, rows: 24, shellId: 1 }, 'shell_opened');
  runtime.refuse = 429;
  runtime.drop();
  for (const msg of [
    { type: 'shell_send', shellId: 1, data: 'echo "late $((40 + 2))"\n' },
    { type: 'shell_open', cols: 80, rows: 24, shellId: 2 },
  ]) {
    const { socket, request } = await client();
    await request(msg, 'shell_notice');
    socket.destroy();
  }
  await until(() => /connection lost/i.test(log) && /HTTP 429/.test(log), 'the log');
  runtime.refuse = undefined;

  await stays.request({ type: 'shell_send', shellId: 1, data: 'echo "on $((40 + 3))"\n' }, 'shell_send_ack');
  let screen;
  await until(async () => {
    screen = (await stays.request({ type: 'shell_attach', shellId: 1, noWait: true }, 'shell_attach_batch')).buffered;
    return screen.includes('on 43');
  }, 'the input that was still wanted');
  assert.ok(!screen.includes('late'), screen);
  const { shells } = await stays.request({ type: 'shell_list' }, 'shell_list_result');
  assert.deepEqual(shells.map((s) => s.shellId), [1]);
  assert.match(log, /reconnected/i);
});

test('a new daemon finds the shells an earlier one left', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  const first = connect(t, runtime);
  await first.open(3, 80, 24);
  await first.send(3, 'cd /; X=kept\n');
  assert.deepEqual(first.changes, [true]);
  first.close('restart');
  const second = connect(t, runtime, true);
  assert.equal((await second.find(3)).status, 'running');
  await second.send(3, 'echo "$PWD-$X"\n');
  await shows(second, 3, '/-kept');
  await second.send(3, 'exit\n');
  await until(async () => (await second.list())[0].status === 'closed', 'the shell to close');
});

test('one viewer per shell, nine shells at a time', tmux, async (t) => {
  const runtime = await sshRuntime(t);
  const shells = connect(t, runtime);
  for (let id = 1; id <= 10; id++) await shells.open(id, 80, 24);
  const viewers = [];
  for (let id = 1; id <= 9; id++) { viewers.push(viewer()); await shells.attach(id, 80, 24, viewers.at(-1)); }
  await assert.rejects(shells.attach(10, 80, 24, viewer()), /9 shells are attached/);
  await shells.send(10, 'echo "still $((40 + 2))"\n');
  await shows(shells, 10, 'still 42');
  assert.equal(runtime.peakChannels, 10);

  const taker = viewer();
  await shells.attach(1, 80, 24, taker);
  assert.equal(viewers[0].reason, 'detached by another client');
  shells.input(1, viewers[0], 'echo wrong\n');
  shells.input(1, taker, 'echo "ta""ken"\n');
  await until(() => taker.text.includes('taken'), 'output for the new viewer');
  assert.ok(!(await shells.snapshot(1)).buffered.includes('wrong'));

  shells.detach(viewers[1]);
  await delay(300);
  await shells.attach(10, 80, 24, viewer());
  assert.equal(viewers[1].reason, undefined);
  assert.equal((await shells.find(2)).status, 'running');
});

test('a command cut off by a drop is repeated only if that is safe', { timeout: 20_000 }, async (t) => {
  const runtime = await sshRuntime(t, {
    onExec(command, r) { if (r.commands.filter((c) => c === command).length === 1) r.drop(); },
  });
  const connection = new SshConnection(() => runtime.url, () => 'token');
  t.after(() => connection.close());
  await assert.rejects(connection.run('sleep 0.2; echo once'), ConnectionLostError);
  assert.equal(runtime.commands.length, 1);
  assert.equal((await connection.run('sleep 0.2; echo again', { repeatable: true })).stdout, 'again\n');
  assert.equal(runtime.commands.filter((c) => c.includes('again')).length, 2);
});

test('commands that end at once report their result', { timeout: 20_000 }, async (t) => {
  const connection = new SshConnection(((r) => () => r.url)(await sshRuntime(t)), () => 'token');
  t.after(() => connection.close());
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => connection.run(`echo ${i}; echo e >&2; exit ${i}`)));
  results.forEach((r, i) => assert.deepEqual(r, { code: i, stdout: `${i}\n`, stderr: 'e\n' }));
});

test('refusals are retried for a while, then reported', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { SshRefusedError } = await import('../.test-build/terminal/ssh-connection.js');
  for (const [status, seconds] of [[404, 20], [502, 60], [429, 200]]) {
    let attempts = 0, error;
    const connection = new SshConnection(() => '', () => '');
    connection.dial = async () => { attempts++; throw new SshRefusedError(status); };
    connection.run('true').catch((err) => { error = err; });
    const start = Date.now();
    while (!error && Date.now() - start < 300_000) {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      if (!error) t.mock.timers.tick(1_000);
    }
    assert.match(error.message, new RegExp(`HTTP ${status}`));
    const waited = (Date.now() - start) / 1000;
    assert.ok(waited >= seconds && waited <= seconds + 6, `${status}: ${waited}s`);
    const before = attempts;
    t.mock.timers.tick(600_000);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(attempts, before, 'nothing left to connect for');
    connection.close();
  }
});

test('one failure of another kind does not cut short the wait for a refused connection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { SshRefusedError } = await import('../.test-build/terminal/ssh-connection.js');
  const connection = new SshConnection(() => '', () => '');
  t.after(() => connection.close());
  const start = Date.now();
  const elapsed = () => (Date.now() - start) / 1000;
  connection.dial = async () => {
    throw elapsed() > 75 && elapsed() < 90 ? new Error('Opening handshake has timed out') : new SshRefusedError(429);
  };
  let error;
  connection.run('true').catch((err) => { error = err; });
  while (!error && elapsed() < 300) {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    if (!error) t.mock.timers.tick(1_000);
  }
  assert.match(error.message, /HTTP 429/);
  assert.ok(elapsed() >= 200 && elapsed() <= 206, `${elapsed()}s`);
});

test('closing cancels a handshake in progress', { timeout: 10_000 }, async (t) => {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let socket;
  const upgrade = new Promise((resolve) => server.on('upgrade', (_req, s) => { socket = s; resolve(); }));
  t.after(() => { socket.destroy(); server.close(); });
  const connection = new SshConnection(() => `http://127.0.0.1:${server.address().port}`, () => '');
  const rejected = assert.rejects(connection.run('true'), /closed/);
  await upgrade;
  connection.close();
  await rejected;
  await assert.rejects(connection.run('true'), /closed/);
});
