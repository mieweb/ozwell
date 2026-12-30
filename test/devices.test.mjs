import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/ozwell.mjs', import.meta.url));
const env = { ...process.env, ORCHESTRATOR_TOKEN: 'operator-secret', OZWELL_USER_ID: 'alice' };
const run = (args, overrides) => exec(process.execPath, [cli, 'devices', ...args], { env: { ...env, ...overrides } });
const rejected = (promise, expected) => assert.rejects(promise, error => {
  assert.equal(error.stdout, '');
  assert.match(error.stderr, expected);
  assert.doesNotMatch(error.stderr, /operator-secret|private-link/);
  return error.code === 1;
});

async function fixture(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    requests.push([req.method, req.url, req.headers.authorization, req.headers['user-id'], req.headers['x-ozwell-user-id'], body]);
    respond(res, origin, requests.length);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, requests, call: (action, ...args) => run([action, '--server', origin, ...args]) };
}

test('lists safe fields and requests a one-time private link for the selected user', async t => {
  const device = { device_id: 'abc', name: 'Laptop', online: true };
  const api = await fixture(t, (res, origin, n) => res.end(JSON.stringify(n === 1
    ? { devices: [{ ...device, status: { extra: 'operator-secret' } }] } : { url: origin + '/#login=private-link' })));
  assert.deepEqual(JSON.parse((await api.call('list')).stdout), { devices: [device] });
  assert.equal((await api.call('login', '--user', 'bob')).stdout, api.origin + '/#login=private-link\n');
  assert.deepEqual(api.requests, [
    ['GET', '/api/v1/devices', 'Bearer operator-secret', 'alice', 'alice', ''],
    ['POST', '/api/v1/devices/browser', 'Bearer operator-secret', 'bob', 'bob', '{}'],
  ]);
});

test('does not follow redirects, echo failures or print untrusted browser links', async t => {
  const api = await fixture(t, (res, origin, n) => {
    if (n === 1) return res.writeHead(307, { Location: '/redirect' }).end();
    if (n === 2) return res.writeHead(401).end('operator-secret');
    const url = ['https://other.example/#login=private-link', origin + '/?login=private-link', origin + '/#login=operator-secret'][n - 3];
    res.end(JSON.stringify({ url }));
  });
  await rejected(api.call('login'), /Could not reach/);
  await rejected(api.call('login'), /HTTP 401/);
  for (let i = 0; i < 3; i++) await rejected(api.call('login'), /Unexpected Orchestrator response/);
  assert.equal(api.requests.length, 5);
});

test('exits on an HTTP error without waiting for the body to finish', async t => {
  const { origin } = await fixture(t, res => res.writeHead(401).write('operator-secret'));
  const args = [cli, 'devices', 'list', '--server', origin];
  await rejected(exec(process.execPath, args, { env, timeout: 5_000 }), /HTTP 401/);
});

test('rejects insecure origins, embedded credentials and missing configuration', async () => {
  for (const server of ['http://other.example', 'https://operator-secret@example.org', 'https://example.org/path']) {
    await rejected(run(['list', '--server', server]), /HTTPS Orchestrator origin/);
  }
  const args = ['list', '--server', 'http://localhost'];
  await rejected(run(args, { ORCHESTRATOR_TOKEN: '' }), /ORCHESTRATOR_TOKEN/);
  await rejected(run(args, { OZWELL_USER_ID: '' }), /OZWELL_USER_ID/);
});
