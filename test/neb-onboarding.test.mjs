import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { requestNebPairing } from '../src/neb-onboarding.mjs';

const key = 'q'.repeat(43);
const origin = 'https://example.org';

function simulatedTerminal(answers) {
  const input = new PassThrough();
  input.isTTY = true;
  const output = new Writable({
    write(chunk, encoding, done) {
      const text = chunk.toString();
      transcript.push(text);
      if (text.includes('(input hidden):')) {
        const answer = answers.shift();
        if (answer === undefined) throw new Error('Unexpected prompt');
        setImmediate(() => input.write(answer + '\n'));
      }
      done();
    },
  });
  output.isTTY = true;
  const transcript = [];
  const opened = [];
  return { input, output, transcript, opened, open: url => opened.push(url) };
}

test('first launch asks for an origin, opens that dashboard and reads a pasted curl command privately', async t => {
  const io = simulatedTerminal(['example.org', `curl -fsS '${origin}/pair/${key}' | sh`]);
  const result = await requestNebPairing({}, io);
  t.after(result.cleanup);
  assert.deepEqual(io.opened, [origin]);
  assert.equal(result.origin, origin);
  assert.equal(readFileSync(result.enrollmentFile, 'utf8'), key);
  if (process.platform !== 'win32') assert.equal(statSync(result.enrollmentFile).mode & 0o777, 0o600);
  assert.ok(io.transcript.join('').includes('Add device'));
  assert.ok(!io.transcript.join('').includes(key));
  result.cleanup();
  assert.equal(existsSync(result.enrollmentFile), false);
});

test('a pairing link at the first prompt needs no further handoff', async t => {
  const io = simulatedTerminal([`${origin}/pair/${key}`]);
  const result = await requestNebPairing({}, io);
  t.after(result.cleanup);
  assert.deepEqual(io.opened, []);
  assert.equal(result.origin, origin);
  assert.equal(readFileSync(result.enrollmentFile, 'utf8'), key);
});

test('a saved or explicit server only accepts a link from that origin', async () => {
  const io = simulatedTerminal([`https://elsewhere.example/pair/${key}`]);
  await assert.rejects(requestNebPairing({origin}, io), /belongs to a different Orchestrator/);
  assert.deepEqual(io.opened, [origin]);
  assert.ok(!io.transcript.join('').includes(key));
});

test('invalid remote HTTP and credential-bearing origins are rejected before opening a browser', async () => {
  for (const value of ['http://example.org', 'https://user@example.org', origin + '/other']) {
    const io = simulatedTerminal([value]);
    await assert.rejects(requestNebPairing({}, io), /HTTPS address/);
    assert.deepEqual(io.opened, []);
  }
});

test('unattended starts require a configured target and can use a caller-owned token file', async () => {
  const io = { input: { isTTY: false }, output: { isTTY: false }, open: () => assert.fail() };
  await assert.rejects(requestNebPairing({}, io), /--local-only/);
  const supplied = { origin, enrollmentFile: '/operator/token' };
  const result = await requestNebPairing(supplied, io);
  assert.equal(result.enrollmentFile, supplied.enrollmentFile);
  result.cleanup();
});
