import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import {
  AcceleratorUnavailableError,
  ColabClient,
  ColabRequestError,
  InsufficientQuotaError,
  TooManyAssignmentsError,
} from '../.test-build/colab/client.js';
import { ConnectionRefresher } from '../.test-build/runtime/connection-refresher.js';

/** A client whose three API domains are one local server run by `handle`. */
async function api(t, handle) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://x');
    const request = {
      method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      body: raw ? JSON.parse(raw) : undefined,
    };
    requests.push(request);
    const reply = handle(request, requests.length);
    if (!reply) return req.socket.destroy();
    const [status, body] = reply;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const domain = new URL(`http://127.0.0.1:${server.address().port}`);
  return { requests, client: new ColabClient(domain, domain, domain, async () => 'access') };
}

const RUNTIME = {
  name: 'runtimes/abc-1',
  runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_HIGHMEM' },
  connectionInfo: { endpoint: 'gpu-ep', url: 'https://proxy', token: 'tok', expireTime: '2026-12-24T14:00:25.045836582Z' },
};
const failed = (code, reason) => ({
  name: 'operations/1', done: true,
  error: { code, message: 'backend says no', details: [{ '@type': 'other', reason: 7 }, { reason }] },
});

test('createRuntime waits through unfinished answers and dropped connections', async (t) => {
  const { client, requests } = await api(t, (_, n) => [
    [200, { name: 'operations/1' }],
    [200, { name: 'operations/1', done: false }],
    undefined,
    [503, {}],
    [200, { name: 'operations/1', done: true, response: { '@type': 'Runtime', ...RUNTIME } }],
  ][n - 1]);
  const runtime = await client.createRuntime({ variant: 'GPU', accelerator: 'T4', shape: 1, version: '2026.10' });
  assert.equal(runtime.id, 'abc-1');
  assert.equal(runtime.endpoint, 'gpu-ep');
  assert.equal(runtime.machineShape, 1);
  assert.equal(runtime.proxy.tokenExpiry.toISOString(), '2026-12-24T14:00:25.045Z');
  const [create, ...waits] = requests;
  assert.equal(create.method, 'POST');
  assert.equal(create.path, '/v1beta/runtimes');
  assert.match(create.query.requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(create.body, {
    runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_HIGHMEM' }, version: '2026.10',
  });
  assert.equal(waits.length, 4);
  for (const wait of waits) assert.equal(wait.path, '/v1/operations/1:wait');
});

test('createRuntime asks for the standard shape unless told otherwise', async (t) => {
  const { client, requests } = await api(t, () => [200, { name: 'operations/1', done: true, response: RUNTIME }]);
  for (const accelerator of ['G4', 'H100', 'L4']) {
    await client.createRuntime({ variant: 'GPU', accelerator });
    assert.deepEqual(requests.at(-1).body.runtimeSpec, {
      variant: 'VARIANT_GPU', accelerator, shape: 'SHAPE_STANDARD',
    });
  }
});

test('createRuntime maps refusals to specific errors', async (t) => {
  let answer;
  const { client, requests } = await api(t, () => [200, answer]);
  const create = (params) => client.createRuntime(params);
  const gpu = { variant: 'GPU', accelerator: 'H100' };
  answer = failed(9, 'TOO_MANY_ACTIVE_RUNTIMES');
  await assert.rejects(create(gpu), (e) => e instanceof TooManyAssignmentsError && /limit reached for H100/.test(e.message));
  answer = failed(9, 'QUOTA_EXCEEDED_USAGE_TIME');
  await assert.rejects(create(gpu), InsufficientQuotaError);
  answer = failed(9, 'SOMETHING_ELSE');
  await assert.rejects(create(gpu), (e) => e instanceof AcceleratorUnavailableError && /H100.*backend says no/.test(e.message));
  await assert.rejects(create({ variant: 'DEFAULT' }), /backend says no \(code 9, SOMETHING_ELSE\)/);
  assert.equal(requests.at(-1).body.runtimeSpec.accelerator, 'NONE');
});

test('listRuntimes skips entries that cannot be connected to', async (t) => {
  let answer = { runtimes: [{ name: 'runtimes/starting', runtimeSpec: RUNTIME.runtimeSpec }, RUNTIME] };
  const { client } = await api(t, () => [200, answer]);
  assert.deepEqual((await client.listRuntimes()).map((r) => r.endpoint), ['gpu-ep']);
  answer = {};
  assert.deepEqual(await client.listRuntimes(), []);
});

test('deleteRuntime tolerates a missing runtime', async (t) => {
  const { client, requests } = await api(t, () => [200, {}]);
  await client.deleteRuntime('abc-1');
  assert.equal(requests[0].method, 'DELETE');
  assert.equal(requests[0].path, '/v1beta/runtimes/abc-1');
  assert.equal(requests[0].query.allowMissing, 'true');
});

test('propagateCredentials finds the consent URL among other details', async (t) => {
  let answer = [400, { error: { code: 400, message: 'consent', status: 'FAILED_PRECONDITION', details: [
    { '@type': 'type.googleapis.com/google.rpc.DebugInfo', detail: 'x', metadata: [1] },
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'OAUTH_CONSENT_REQUIRED', domain: 'd',
      metadata: { unauthorized_redirect_uri: 'https://consent' } },
  ] } }];
  const { client, requests } = await api(t, () => answer);
  const params = { authType: 'dfs_ephemeral', dryRun: true };
  assert.deepEqual(await client.propagateCredentials('ep', params), {
    success: false, unauthorizedRedirectUri: 'https://consent',
  });
  assert.deepEqual(requests[0].body, {
    endpoint: 'ep', accessTokenType: 'ACCESS_TOKEN_TYPE_DFS_EPHEMERAL', dryRun: true, version: '2',
  });
  answer = [200, {}];
  assert.deepEqual(await client.propagateCredentials('ep', params), { success: true });
  answer = [400, { error: { code: 400, message: 'bad', details: [] } }];
  await assert.rejects(client.propagateCredentials('ep', params), (e) => e instanceof ColabRequestError && e.status === 400);
});

function refresher(t, client, tokenExpiry) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-24T00:00:00Z') });
  const released = [];
  const r = new ConnectionRefresher(
    client, '123e4567-e89b-42d3-a456-426614174000', 'ep', 'old', 'https://old',
    new Date(tokenExpiry), (e) => { released.push(e.status); },
  );
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const tick = async (ms) => { t.mock.timers.tick(ms); await settle(); };
  return { r, released, settle, tick };
}
const MIN = 60_000;
const listed = (endpoint, token = 'new') => ({
  id: 'notebook', endpoint, proxy: { url: 'https://new', token, tokenExpiry: new Date('2026-12-24T02:00:00Z') },
});

test('the refresher checks every 5 minutes and renews the token before it expires', async (t) => {
  let gets = 0;
  const client = { listRuntimes: async () => [listed('other'), listed('ep')], getRuntime: async () => { gets++; return listed('ep'); } };
  const { r, released, settle, tick } = refresher(t, client, '2026-12-24T00:18:00Z');
  r.start();
  await settle();
  await tick(5 * MIN);
  assert.equal(gets, 1);
  assert.equal(r.token, 'old');
  await tick(5 * MIN);
  assert.equal(r.token, 'new');
  assert.equal(r.proxyUrl, 'https://new');
  r.stop();
  await tick(60 * MIN);
  assert.equal(gets, 2);
  assert.deepEqual(released, []);
});

test('the refresher reports a release, but not a failed check', async (t) => {
  let get = async () => { throw new TypeError('fetch failed'); };
  const client = { listRuntimes: async () => [listed('ep')], getRuntime: () => get() };
  const { r, released, settle, tick } = refresher(t, client, '2026-12-24T01:00:00Z');
  t.mock.method(console, 'error', () => {});
  r.start();
  await settle();
  await tick(5 * MIN);
  assert.deepEqual(released, []);
  // Same notebook, but a new VM.
  get = async () => listed('another-vm');
  await tick(30_000);
  assert.deepEqual(released, [404]);
});
