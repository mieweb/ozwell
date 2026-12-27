import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const moduleUrl = new URL('../src/agent-create.mjs', import.meta.url).href;
const create = `import { createAgent } from ${JSON.stringify(moduleUrl)}; await createAgent(process.argv.slice(1));`;
const load = `import { loadAgent } from ${JSON.stringify(moduleUrl)}; const {name, server} = await loadAgent(process.argv[1]); console.log(JSON.stringify({name,server}));`;
const yaml = 'name: Example\ninstructions: Summarize my notes.\n';
const response = { agent_id: 'agent-123', agent_key: 'agent-test-token', parent_key: 'response-secret' };

async function fixture(t, listener) {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-create-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'example.yaml');
  const configDir = join(dir, 'config');
  await writeFile(file, yaml);
  const routes = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    routes.push({ url: req.url, method: req.method, headers: req.headers, body });
    listener(res, routes.length);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const run = (script, args) => exec(process.execPath, ['--input-type=module', '-e', script, '--', ...args], {
    env: { OZWELL_CONFIG_DIR: configDir, OZWELL_API_KEY: 'fake-parent' },
  });
  return {
    routes, base, configDir,
    create: (...args) => run(create, ['--server', base + '/', '--file', file, ...args]),
    load: name => run(load, [name]),
  };
}

test('registers raw YAML relative to the server URL and stores only agent-scoped credentials', async t => {
  const ctx = await fixture(t, res => res.writeHead(201).end(JSON.stringify(response)));
  const result = await ctx.create();
  assert.equal(ctx.routes.length, 1);
  const [request] = ctx.routes;
  assert.deepEqual([request.method, request.url], ['POST', '/api/v1/agents']);
  assert.equal(request.headers.authorization, 'Bearer fake-parent');
  assert.equal(request.headers['content-type'], 'application/yaml');
  assert.equal(request.body, yaml);
  assert.match(result.stdout, /Registered "example"/);
  assert.doesNotMatch(result.stdout + result.stderr, /agent-test-token|fake-parent|response-secret/);
  const path = join(ctx.configDir, 'agents', 'example', 'registration.json');
  const profile = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(Object.keys(profile).sort(), ['agentId', 'agentKey', 'name', 'runnerToken', 'server']);
  assert.deepEqual([profile.name, profile.agentId, profile.agentKey], ['example', response.agent_id, response.agent_key]);
  assert.match(profile.runnerToken, /^[\w-]{43}$/);
  assert.deepEqual(JSON.parse((await ctx.load('example')).stdout), { name: 'example', server: ctx.base });
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('concurrent creation with the same local name sends only one request', async t => {
  const ctx = await fixture(t, res => res.end(JSON.stringify(response)));
  const results = await Promise.allSettled([ctx.create('--name', 'notes'), ctx.create('--name', 'notes')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.stderr, /already registered or reserved/);
  assert.equal(ctx.routes.length, 1);
  assert.equal(JSON.parse((await ctx.load('notes')).stdout).name, 'notes');
});

test('explicit rejection frees the name and never prints the server body', async t => {
  const ctx = await fixture(t, (res, n) => n === 1 ? res.writeHead(401).end('fake-parent') : res.end(JSON.stringify(response)));
  await assert.rejects(ctx.create(), error => {
    assert.match(error.stderr, /HTTP 401/);
    assert.doesNotMatch(error.stderr, /fake-parent/);
    return true;
  });
  await ctx.create();
  assert.equal(ctx.routes.length, 2);
});

test('ambiguous response keeps the reserved name so retrying cannot duplicate an agent', async t => {
  const ctx = await fixture(t, res => res.end(JSON.stringify({ unexpected: 'private-content' })));
  await assert.rejects(ctx.create(), /incomplete agent registration/);
  await assert.rejects(ctx.create(), /already registered or reserved/);
  assert.equal(ctx.routes.length, 1);
});

test('prevents path traversal aliases and refuses a redirect without forwarding the parent key', async t => {
  const ctx = await fixture(t, res => res.writeHead(307, { Location: '/other-server' }).end());
  await assert.rejects(ctx.create('--name', '../../outside'), /Use a local agent name/);
  assert.equal(ctx.routes.length, 0);
  await assert.rejects(ctx.create(), /HTTP 307/);
  assert.equal(ctx.routes.length, 1);
});
