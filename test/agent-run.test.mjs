import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const RUNNER = new URL('../src/agent-run.mjs', import.meta.url).href;
const START = `import {runAgent} from ${JSON.stringify(RUNNER)}; await runAgent(process.argv.slice(1));`;

async function fixture(t) {
  const records = [];
  const completion = { choices: [{ message: { role: 'assistant', content: 'It works.' } }] };
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    records.push({ url: req.url, auth: req.headers.authorization, id: req.headers['agent-id'], name: req.headers['agent-name'], body });
    if (body.messages[0].content === 'upstream failure') {
      res.writeHead(401).end('Private diagnostic');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(completion));
    }
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => new Promise((done) => { api.close(done); api.closeAllConnections(); }));

  const config = await mkdtemp(join(tmpdir(), 'ozwell-agent-run-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  const dir = join(config, 'agents', 'fixture');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const profile = {
    name: 'fixture', server: `http://127.0.0.1:${api.address().port}/test`,
    agentId: 'fixture-id', agentKey: 'test-scoped-agent-key', runnerToken: 'test-local-runner-token',
  };
  await writeFile(join(dir, 'registration.json'), JSON.stringify(profile), { mode: 0o600 });

  async function start(id) {
    const env = { ...process.env, OZWELL_CONFIG_DIR: config };
    delete env.OZWELL_RUNNER_TOKEN;
    if (id === undefined) delete env.OZWELL_AGENT_ID;
    else env.OZWELL_AGENT_ID = id;
    const proc = spawn(process.execPath, ['--input-type=module', '-e', START, '--', 'fixture', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const exited = once(proc, 'close');
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); });
    const [chunk] = await Promise.race([once(proc.stdout, 'data'), exited.then(() => { throw new Error(stderr || 'Worker failed to start'); })]);
    const address = chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(address);
    const post = (body, token = profile.runnerToken) => fetch(address + '/run', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body,
    });
    async function stop() {
      proc.kill('SIGTERM');
      const [code] = await exited;
      if (process.platform !== 'win32') assert.equal(code, 0);
    }
    return { address, post, stop };
  }
  return { start, records, completion, profile };
}

test('worker accepts authenticated local prompts and sends only its scoped agent key upstream', { timeout: 15_000 }, async (t) => {
  const { start, records, completion, profile } = await fixture(t);
  const { address, post, stop } = await start();
  assert.equal((await fetch(address + '/health')).status, 204);
  assert.equal((await post('{"prompt":"hello"}', profile.agentKey)).status, 401);
  assert.equal((await post('{"prompt":""}')).status, 400);
  assert.equal((await post('x'.repeat(65537))).status, 413);
  assert.equal(records.length, 0);

  const response = await post('{"prompt":"hello"}');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), completion);
  assert.match(records[0].id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(records, [{
    id: records[0].id, name: 'fixture',
    url: '/test/v1/chat/completions', auth: 'Bearer test-scoped-agent-key',
    body: { messages: [{ role: 'user', content: 'hello' }], stream: false },
  }]);
  const rejected = await post('{"prompt":"upstream failure"}');
  assert.equal(records[1].id, records[0].id);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), { error: 'Ozwell API returned HTTP 401.' });

  await stop();
});

test('workers preserve an explicit agent ID across restarts', { timeout: 15_000 }, async (t) => {
  const { start, records } = await fixture(t);
  const id = 'Builder-'.padEnd(256, 'x');
  for (let i = 0; i < 2; i++) {
    const worker = await start(id);
    assert.equal((await worker.post('{"prompt":"hello"}')).status, 200);
    await worker.stop();
  }
  assert.deepEqual(records.map(record => record.id), [id, id]);
});

test('workers reject invalid agent IDs before listening', { timeout: 15_000 }, async (t) => {
  const { start } = await fixture(t);
  for (const id of ['', 'two words', 'x'.repeat(257)]) {
    await assert.rejects(start(id), /OZWELL_AGENT_ID must be/);
  }
});
