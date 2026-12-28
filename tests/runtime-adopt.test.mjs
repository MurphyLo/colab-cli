import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILD = fileURLToPath(new URL('../.test-build/', import.meta.url));

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-adopt-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/**
 * Runs a snippet against the real RuntimeManager with a fake Colab client, in
 * a fresh process so config resolves the temp HOME. `active` lists the
 * account's runtimes as the client would return them.
 */
function run(home, body) {
  const env = { ...process.env, HOME: home, FORCE_COLOR: '0' };
  delete env.COLAB_KAGGLE_URL;
  delete env.COLAB_PROFILE;
  const script = `
    const storage = await import(${JSON.stringify(path.join(BUILD, 'runtime/storage.js'))});
    const { RuntimeManager } = await import(${JSON.stringify(path.join(BUILD, 'runtime/runtime-manager.js'))});
    const calls = { list: 0, deleted: [] };
    let active = [];
    const runtime = (endpoint, id = 'id-' + endpoint) => ({
      id, endpoint, accelerator: 'T4', variant: 'GPU', machineShape: 1,
      proxy: { url: 'https://' + endpoint + '.proxy', token: 'tok-' + endpoint, tokenExpiry: new Date(Date.now() + 3600_000) },
    });
    const client = {
      listRuntimes: async () => { calls.list++; return active; },
      deleteRuntime: async (id) => { calls.deleted.push(id); },
      getJupyterStatus: async () => ({ started: new Date('2026-01-01T00:00:00Z') }),
    };
    const manager = new RuntimeManager(client);
    const attempt = (p) => p.then((s) => s, (err) => ({ error: err.message }));
    ${body}
  `;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf-8' }),
  );
}

test('an explicit endpoint created elsewhere is adopted once with its proxy credentials', (t) => {
  const out = run(tempHome(t), `
    active = [runtime('web-ep')];
    const first = await manager.resolveTarget('web-ep');
    const second = await manager.resolveTarget('web-ep');
    console.log(JSON.stringify({ first, second, stored: storage.listStoredServers() }));
  `);
  assert.equal(out.first.id, out.second.id);
  assert.match(out.first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(out.stored.length, 1);
  assert.deepEqual(
    {
      label: out.stored[0].label,
      variant: out.stored[0].variant,
      endpoint: out.stored[0].endpoint,
      proxyUrl: out.stored[0].proxyUrl,
      token: out.stored[0].token,
      kernelName: out.stored[0].kernelName,
      dateAssigned: out.stored[0].dateAssigned,
    },
    {
      label: 'Colab GPU T4',
      variant: 'GPU',
      endpoint: 'web-ep',
      proxyUrl: 'https://web-ep.proxy',
      token: 'tok-web-ep',
      kernelName: 'python3',
      dateAssigned: '2026-01-01T00:00:00.000Z',
    },
  );
});

test('an explicit endpoint the account no longer has is rejected without a record', (t) => {
  const out = run(tempHome(t), `
    active = [runtime('other-ep')];
    const result = await attempt(manager.resolveTarget('gone-ep'));
    console.log(JSON.stringify({ result, stored: storage.listStoredServers().length }));
  `);
  assert.match(out.result.error, /Runtime gone-ep is not active/);
  assert.equal(out.stored, 0);
});

test('destroy resolves the endpoint afresh, so a reused notebook ID is not deleted', (t) => {
  const out = run(tempHome(t), `
    active = [runtime('old-vm', 'notebook')];
    await manager.resolveTarget('old-vm');
    active = [runtime('new-vm', 'notebook')];
    await manager.destroy('old-vm');
    const afterGone = [...calls.deleted];
    await manager.destroy('new-vm');
    console.log(JSON.stringify({ afterGone, deleted: calls.deleted, stored: storage.listStoredServers().length }));
  `);
  assert.deepEqual(out, { afterGone: [], deleted: ['notebook'], stored: 0 });
});

test('without an endpoint or local records, only a sole active runtime is adopted', (t) => {
  const out = run(tempHome(t), `
    active = [runtime('a'), runtime('b')];
    const several = await attempt(manager.resolveTarget());
    active = [];
    const none = await attempt(manager.resolveTarget());
    active = [runtime('solo')];
    const refused = await attempt(manager.resolveTarget(undefined, { adoptSole: false }));
    const storedAfterRefusal = storage.listStoredServers().length;
    const sole = await manager.resolveTarget();
    console.log(JSON.stringify({ several, none, refused, storedAfterRefusal, sole: sole.endpoint }));
  `);
  assert.match(out.several.error, /Active runtimes: a, b\. Use --endpoint/);
  assert.match(out.none.error, /No runtime found/);
  assert.match(out.refused.error, /Active runtimes: solo\. Use --endpoint/);
  assert.equal(out.storedAfterRefusal, 0);
  assert.equal(out.sole, 'solo');
});

const STORED = `{
  id: '123e4567-e89b-42d3-a456-426614174000', label: 'Colab GPU T4', variant: 'GPU',
  accelerator: 'T4', endpoint: 'cli-ep', proxyUrl: 'https://cli.proxy', token: 'old',
  dateAssigned: new Date('2026-06-01T00:00:00Z'), kernelName: 'python3',
}`;

test('an expired token on a named record is renewed and saved', (t) => {
  const out = run(tempHome(t), `
    storage.storeServer({ ...${STORED}, tokenExpiry: new Date(Date.now() - 1000) });
    active = [runtime('cli-ep')];
    const server = await manager.resolveTarget('cli-ep');
    active = [];
    storage.updateServerToken(server.id, 'old', 'https://cli.proxy', new Date(0));
    const gone = await attempt(manager.resolveTarget('cli-ep'));
    console.log(JSON.stringify({ server, gone }));
  `);
  assert.equal(out.server.token, 'tok-cli-ep');
  assert.equal(out.server.proxyUrl, 'https://cli-ep.proxy');
  assert.ok(new Date(out.server.tokenExpiry) > new Date());
  assert.match(out.gone.error, /Runtime cli-ep is not active/);
});

test('an expired token on the default record is renewed from the listing', (t) => {
  const out = run(tempHome(t), `
    storage.storeServer({ ...${STORED}, tokenExpiry: new Date(Date.now() + 30_000) });
    active = [runtime('cli-ep')];
    const server = await manager.resolveTarget();
    console.log(JSON.stringify({ server, stored: storage.listStoredServers()[0], lists: calls.list }));
  `);
  assert.equal(out.lists, 1);
  assert.equal(out.server.token, 'tok-cli-ep');
  assert.equal(out.stored.token, 'tok-cli-ep');
  assert.equal(out.stored.proxyUrl, 'https://cli-ep.proxy');
});

test('a token that is still valid is left alone', (t) => {
  const out = run(tempHome(t), `
    storage.storeServer({ ...${STORED}, tokenExpiry: new Date(Date.now() + 600_000) });
    active = [runtime('cli-ep')];
    const named = await manager.resolveTarget('cli-ep');
    const fallback = await manager.resolveTarget();
    console.log(JSON.stringify({ tokens: [named.token, fallback.token, storage.listStoredServers()[0].token] }));
  `);
  assert.deepEqual(out, { tokens: ['old', 'old', 'old'] });
});

test('adopting an older runtime does not replace a newer local default', (t) => {
  const out = run(tempHome(t), `
    storage.storeServer({
      id: '123e4567-e89b-42d3-a456-426614174000', label: 'Colab GPU T4', variant: 'GPU',
      accelerator: 'T4', endpoint: 'cli-ep', proxyUrl: 'https://cli.proxy', token: 't',
      tokenExpiry: new Date(0), dateAssigned: new Date('2026-06-01T00:00:00Z'), kernelName: 'python3',
    });
    active = [runtime('cli-ep'), runtime('web-ep')];
    await manager.resolveTarget('web-ep');
    const fallback = await manager.resolveTarget();
    console.log(JSON.stringify({ fallback: fallback.endpoint, stored: storage.listStoredServers().length }));
  `);
  assert.deepEqual(out, { fallback: 'cli-ep', stored: 2 });
});

test('an unreadable record costs only itself', (t) => {
  const out = run(tempHome(t), `
    const fs = await import('node:fs');
    const { SERVERS_FILE } = await import(${JSON.stringify(path.join(BUILD, 'config.js'))});
    storage.storeServer({ ...${STORED}, tokenExpiry: new Date(0) });
    const raw = JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf-8'));
    fs.writeFileSync(SERVERS_FILE, JSON.stringify([{ id: 'not-a-uuid' }, ...raw]));
    const read = storage.listStoredServers().map((s) => s.endpoint);
    active = [runtime('web-ep')];
    await manager.resolveTarget('web-ep');
    const files = fs.readdirSync((await import('node:path')).dirname(SERVERS_FILE));
    console.log(JSON.stringify({ read, after: storage.listStoredServers().map((s) => s.endpoint), files }));
  `);
  assert.deepEqual(out, { read: ['cli-ep'], after: ['cli-ep', 'web-ep'], files: ['servers.json'] });
});

test('runtime list marks runtimes this CLI did not create, adopted or not', (t) => {
  const out = run(tempHome(t), `
    const { listRuntimesCommand } = await import(${JSON.stringify(path.join(BUILD, 'commands/runtime.js'))});
    const { setJsonMode } = await import(${JSON.stringify(path.join(BUILD, 'output/json-output.js'))});
    storage.storeServer({ ...${STORED}, endpoint: 'own-ep', tokenExpiry: new Date(0) });
    active = [runtime('own-ep'), runtime('adopted-ep'), runtime('unknown-ep')];
    await manager.resolveTarget('adopted-ep');
    const lines = [];
    const print = console.log;
    console.log = (line) => lines.push(line);
    await listRuntimesCommand(manager);
    const text = lines.splice(0).join('\\n');
    setJsonMode(true);
    const write = process.stdout.write;
    process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
    await listRuntimesCommand(manager);
    process.stdout.write = write;
    console.log = print;
    console.log(JSON.stringify({ text, json: JSON.parse(lines.join('')) }));
  `);
  assert.match(out.text, /own-ep - created/);
  assert.match(out.text, /adopted-ep\* - created/);
  assert.match(out.text, /unknown-ep\* - created/);
  assert.deepEqual(
    out.json.runtimes.map((r) => [r.endpoint, r.origin]),
    [['own-ep', 'local'], ['adopted-ep', 'external'], ['unknown-ep', 'external']],
  );
});
