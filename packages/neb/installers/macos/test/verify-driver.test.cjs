'use strict';

// Exercise the pinned SDK against an isolated fake socket. The real driver,
// user's desktop and macOS permission APIs are never invoked.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { createServer } = require('node:net');
const { join } = require('node:path');

const bundle = 'org.test.OzwellConnect';
const pid = 1234;
const tool = structuredContent => ({ content: [], structuredContent, isError: false });

function response(request) {
  if (request.method === 'metadata') return {
    contract_version: '0.8.0', tools_list_schema_version: '1', capability_version: '1',
    mcp_protocol_version: '2025-06-18', driver_version: '0.38.0', embedded: true, pid, host_bundle_id: bundle,
  };
  if (request.method === 'session_end') return {};
  switch (request.name) {
    case 'health_report': return tool({ checks: [{ name: 'bundle_identity', status: 'pass', data: {
      bundle_identifier: bundle, configured_bundle_identifier: bundle,
      identity_source: 'parent_application', parent_process_id: process.pid,
    } }] });
    case 'check_permissions': return tool({ accessibility: true, screen_recording: true, source: {
      attribution: 'host', embedded: true, pid, responsible_ppid: process.pid, host_bundle_id: bundle, disclaim_env: false,
    } });
    default: throw new Error('Unexpected request ' + request.method + ' ' + request.name);
  }
}

async function run(t, change) {
  const directory = mkdtempSync('/tmp/oz-probe-');
  const socket = join(directory, 'test.sock');
  const calls = [];
  const server = createServer(client => {
    let line = '';
    client.setEncoding('utf8').on('data', chunk => {
      line += chunk;
      if (!line.includes('\n')) return;
      const request = JSON.parse(line);
      const result = response(request);
      calls.push(request);
      change?.(request.name ?? request.method, result);
      client.end(JSON.stringify({ ok: true, result }) + '\n');
    });
  });
  t.after(() => { server.close(); rmSync(directory, { recursive: true, force: true }); });
  server.listen(socket);
  await once(server, 'listening');
  const child = spawn(process.execPath, [
    join(__dirname, '..', 'verify-driver.cjs'), socket, bundle, String(process.pid), String(pid),
  ], { timeout: 5000 });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(output, '');
  const tools = calls.filter(request => request.method === 'call');
  assert.equal(calls.at(-1).method, 'session_end');
  assert.ok(tools.every(tool => tool.session_id === calls.at(-1).session_id));
  return { code, calls: tools };
}

test('verifies actual host and grants without capturing a frame and releases the session silently', async t => {
  const { code, calls } = await run(t);
  assert.equal(code, 0);
  assert.deepEqual(calls.map(c => [c.name, c.args]), [
    ['health_report', { include: ['bundle_identity'] }],
    ['check_permissions', { prompt: false, probe_direct_capture: false }],
  ]);
});

for (const [description, toolName, mutate, expected] of [
  ['another driver process', 'metadata', m => ++m.pid, 2],
  ['different observed bundle', 'health_report', m => { m.checks[0].data.bundle_identifier = 'org.other'; }, 2],
  ['different actual parent', 'health_report', m => ++m.checks[0].data.parent_process_id, 2],
  ['non-host attribution', 'check_permissions', m => { m.source.attribution = 'caller'; }, 2],
  ['stale helper', 'check_permissions', m => ++m.source.pid, 2],
  ['missing Accessibility', 'check_permissions', m => { m.accessibility = false; }, 3],
  ['missing Screen Recording', 'check_permissions', m => { m.screen_recording = false; }, 3],
  ['unverified bundle status', 'health_report', m => { m.checks[0].status = 'fail'; }, 2],
  ['missing host metadata', 'metadata', m => { delete m.host_bundle_id; }, 2],
  ['missing permission attribution', 'check_permissions', m => { delete m.source; }, 2],
]) {
  test('rejects ' + description, async t => {
    const { code } = await run(t, (name, result) => {
      if (name === toolName) mutate(result.structuredContent ?? result);
    });
    assert.equal(code, expected);
  });
}
