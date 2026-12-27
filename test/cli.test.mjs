import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../bin/ozwell.mjs', import.meta.url));
const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('the package CLI advertises both agent and device commands', () => {
  const result = invoke('--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /agent create/);
  assert.match(result.stdout, /agent run/);
  assert.match(result.stdout, /neb configure/);
});

test('agent help is available without installing the device runtime', () => {
  for (const action of ['create', 'run']) {
    const result = invoke('agent', action, '--help');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp('ozwell agent ' + action));
  }
});

test('unknown commands produce an error without starting device sharing', () => {
  const result = invoke('agnet');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command/);
});
