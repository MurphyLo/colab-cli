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
 * account's runtimes as the assignments API would return them.
 */
function run(home, body) {
  const env = { ...process.env, HOME: home, FORCE_COLOR: '0' };
  delete env.COLAB_KAGGLE_URL;
  delete env.COLAB_PROFILE;
  const script = `
    const storage = await import(${JSON.stringify(path.join(BUILD, 'runtime/storage.js'))});
    const { RuntimeManager } = await import(${JSON.stringify(path.join(BUILD, 'runtime/runtime-manager.js'))});
    const calls = { refresh: [] };
    let active = [];
    const assignment = (endpoint, proxy = true) => ({
      endpoint, accelerator: 'T4', variant: 'GPU', machineShape: 1,
      ...(proxy ? { runtimeProxyInfo: { url: 'https://' + endpoint + '.proxy', token: 'tok-' + endpoint, tokenExpiresInSeconds: 3600 } } : {}),
    });
    const client = {
      listAssignments: async () => active,
      refreshConnection: async (endpoint) => {
        calls.refresh.push(endpoint);
        return { url: 'https://refreshed.proxy', token: 'refreshed', tokenExpiresInSeconds: 600 };
      },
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
    active = [assignment('web-ep')];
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
    active = [assignment('other-ep')];
    const result = await attempt(manager.resolveTarget('gone-ep'));
    console.log(JSON.stringify({ result, stored: storage.listStoredServers().length }));
  `);
  assert.match(out.result.error, /Runtime gone-ep is not active/);
  assert.equal(out.stored, 0);
});

test('adoption fetches a proxy token when the listing has none', (t) => {
  const out = run(tempHome(t), `
    active = [assignment('bare-ep', false)];
    const server = await manager.resolveTarget('bare-ep');
    console.log(JSON.stringify({ server, refresh: calls.refresh }));
  `);
  assert.deepEqual(out.refresh, ['bare-ep']);
  assert.equal(out.server.proxyUrl, 'https://refreshed.proxy');
  assert.equal(out.server.token, 'refreshed');
});

test('without an endpoint or local records, only a sole active runtime is adopted', (t) => {
  const out = run(tempHome(t), `
    active = [assignment('a'), assignment('b')];
    const several = await attempt(manager.resolveTarget());
    active = [];
    const none = await attempt(manager.resolveTarget());
    active = [assignment('solo')];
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
    const server = await manager.resolveTarget('cli-ep');
    console.log(JSON.stringify({ server, stored: storage.listStoredServers()[0], refresh: calls.refresh }));
  `);
  assert.deepEqual(out.refresh, ['cli-ep']);
  for (const s of [out.server, out.stored]) {
    assert.equal(s.token, 'refreshed');
    assert.equal(s.proxyUrl, 'https://refreshed.proxy');
    assert.ok(new Date(s.tokenExpiry) > new Date());
  }
});

test('an expired token on the default record is renewed from the listing', (t) => {
  const out = run(tempHome(t), `
    storage.storeServer({ ...${STORED}, tokenExpiry: new Date(Date.now() + 30_000) });
    active = [assignment('cli-ep')];
    const server = await manager.resolveTarget();
    console.log(JSON.stringify({ server, stored: storage.listStoredServers()[0], refresh: calls.refresh }));
  `);
  assert.deepEqual(out.refresh, []);
  assert.equal(out.server.token, 'tok-cli-ep');
  assert.equal(out.stored.token, 'tok-cli-ep');
  assert.equal(out.stored.proxyUrl, 'https://cli-ep.proxy');
});

test('a token that is still valid is left alone', (t) => {
  const out = run(tempHome(t), `
    storage.storeServer({ ...${STORED}, tokenExpiry: new Date(Date.now() + 600_000) });
    active = [assignment('cli-ep')];
    const named = await manager.resolveTarget('cli-ep');
    const fallback = await manager.resolveTarget();
    console.log(JSON.stringify({ tokens: [named.token, fallback.token, storage.listStoredServers()[0].token], refresh: calls.refresh }));
  `);
  assert.deepEqual(out, { tokens: ['old', 'old', 'old'], refresh: [] });
});

test('adopting an older runtime does not replace a newer local default', (t) => {
  const out = run(tempHome(t), `
    storage.storeServer({
      id: '123e4567-e89b-42d3-a456-426614174000', label: 'Colab GPU T4', variant: 'GPU',
      accelerator: 'T4', endpoint: 'cli-ep', proxyUrl: 'https://cli.proxy', token: 't',
      tokenExpiry: new Date(0), dateAssigned: new Date('2026-06-01T00:00:00Z'), kernelName: 'python3',
    });
    active = [assignment('cli-ep'), assignment('web-ep')];
    await manager.resolveTarget('web-ep');
    const fallback = await manager.resolveTarget();
    console.log(JSON.stringify({ fallback: fallback.endpoint, stored: storage.listStoredServers().length }));
  `);
  assert.deepEqual(out, { fallback: 'cli-ep', stored: 2 });
});
