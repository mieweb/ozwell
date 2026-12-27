import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const moduleUrl = new URL('../src/neb.mjs', import.meta.url).href;
const invoke = `import { runNeb } from ${JSON.stringify(moduleUrl)}; await runNeb(process.argv.slice(1));`;

async function isolated(t) {
  const root = await mkdtemp(join(tmpdir(), 'ozwell-neb-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('cached Neb receives original arguments and owns the process exit code', async (t) => {
  const cache = await isolated(t);
  const target = `0.1.2-${process.platform}-${process.arch}-abi${process.versions.modules}`;
  const cli = join(cache, 'ozwell', 'neb', target, 'node_modules', 'ozwell', 'dist', 'neb', 'cli.js');
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 17;");
  const args = ['configure', '--sharing-file', 'file with spaces.json'];
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', invoke, '--', ...args], {
    encoding: 'utf8',
    env: { ...process.env, XDG_CACHE_HOME: cache },
  });
  assert.equal(result.status, 17, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test('rejects an unexpected runtime tarball and removes its incomplete installation', async (t) => {
  const root = await isolated(t);
  const npmCli = join(root, 'npm-cli.js');
  await writeFile(npmCli, "require('node:fs').writeFileSync('ozwell-0.1.2.tgz', 'invalid release');");
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', invoke], {
    encoding: 'utf8',
    env: { ...process.env, npm_execpath: npmCli, XDG_CACHE_HOME: root },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Neb release integrity check failed/);
  assert.deepEqual(await readdir(join(root, 'ozwell', 'neb')), []);
});

// No desktop or remote service is started. The simulated config export is
// the boundary to the pinned runtime's own parser; its CLI records the argv
// it receives from the real top-level "ozwell" and "neb" entry points.
async function startupFixture(t) {
  const cache = await isolated(t);
  const target = `0.1.2-${process.platform}-${process.arch}-abi${process.versions.modules}`;
  const dist = join(cache, 'ozwell', 'neb', target, 'node_modules', 'ozwell', 'dist');
  await mkdir(join(dist, 'neb'), { recursive: true });
  await writeFile(join(dirname(dist), 'package.json'), '{"type":"module"}');
  await writeFile(join(dist, 'config.js'), `export function loadConfig(env, argv) {
    if (argv[0]?.startsWith('https://')) throw new Error('unexpected argument: ' + argv[0]);
    return JSON.parse(env.NEB_FIXTURE_CONFIG);
  }`);
  await writeFile(join(dist, 'neb', 'cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)));');
  const tokenFile = join(cache, '.config', 'nebuchadnezzar', 'token');
  const stateFile = join(dirname(tokenFile), 'device.json');
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  return {
    stateFile,
    run(argv, overrides = {}, args = {}, binary = 'ozwell') {
      const env = { ...process.env, XDG_CACHE_HOME: cache, NEB_FIXTURE_CONFIG: JSON.stringify({ config: { tokenFile, ...overrides }, args }) };
      return spawnSync(process.execPath, [fileURLToPath(new URL(`../bin/${binary}.mjs`, import.meta.url)), ...argv], { env, encoding: 'utf8' });
    },
  };
}

function identity() {
  const keys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { format: 'pem', type: 'spki' }, privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  });
  return { origin: 'https://orchestrator.example', connect_url: 'wss://orchestrator.example/device/v1/connect',
    device_id: 'test-device', public_key: keys.publicKey, private_key: keys.privateKey };
}

test('both ozwell invocations and the neb alias resume the saved device without rewriting its identity', async (t) => {
  const fixture = await startupFixture(t);
  const saved = identity();
  const raw = JSON.stringify(saved);
  await writeFile(fixture.stateFile, raw, { mode: 0o600 });
  for (const [binary, argv] of [['ozwell', []], ['ozwell', ['neb']], ['neb', []]]) {
    const result = fixture.run(argv, {}, {}, binary);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['--orchestrator', saved.origin]);
    assert.match(result.stderr, /Reconnecting Neb to https:\/\/orchestrator\.example/);
    assert.match(result.stderr, /local URL.*diagnostics/);
    assert.doesNotMatch(result.stderr, /PRIVATE KEY|test-device/);
  }
  assert.equal(await readFile(fixture.stateFile, 'utf8'), raw);
});

test('uses the runtime-resolved connector path, honors an explicit origin and rejects a different server', async t => {
  const fixture = await startupFixture(t);
  const saved = identity();
  const connectorStateFile = fixture.stateFile + '.other';
  await writeFile(connectorStateFile, JSON.stringify(saved), {mode: 0o600});
  const args = ['neb', '--connector-state-file', connectorStateFile];
  const resumed = fixture.run(args, {connectorStateFile});
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(JSON.parse(resumed.stdout), [...args.slice(1), '--orchestrator', saved.origin]);
  const explicit = fixture.run(args, {connectorStateFile, orchestratorUrl: saved.origin + '/'});
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.deepEqual(JSON.parse(explicit.stdout), args.slice(1));
  const mismatch = fixture.run(args, {connectorStateFile, orchestratorUrl: 'https://elsewhere.example'});
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /different Orchestrator/);
});

test('rejects corrupted or redirected saved identities without revealing their contents', async t => {
  const fixture = await startupFixture(t);
  const saved = identity();
  const badChannel = JSON.stringify({...saved, connect_url: 'wss://elsewhere.example/private-fixture'});
  for (const raw of ['private-fixture', badChannel, JSON.stringify({...saved, connect_url: 'ws://orchestrator.example/private-fixture'})]) {
    await writeFile(fixture.stateFile, raw, {mode: 0o600});
    const result = fixture.run(['neb']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid saved Neb device identity/);
    assert.doesNotMatch(result.stderr, /private-fixture|PRIVATE KEY/);
  }
});

test('local-only, configure, and one-off commands bypass a damaged identity; unattended first-time setup requires a destination', async t => {
  const fixture = await startupFixture(t);
  const fresh = fixture.run(['neb']);
  assert.equal(fresh.status, 1);
  assert.match(fresh.stderr, /--orchestrator.*--enrollment-token-file/);
  const link = fixture.run(['neb', 'https://orchestrator.example/pair/private-fixture']);
  assert.equal(link.status, 1);
  assert.match(link.stderr, /hidden pairing prompt/);
  assert.doesNotMatch(link.stderr, /private-fixture/);
  await writeFile(fixture.stateFile, 'malformed', {mode: 0o600});
  const local = fixture.run(['neb', '--local-only']);
  assert.equal(local.status, 0, local.stderr);
  assert.deepEqual(JSON.parse(local.stdout), []);
  const conflict = fixture.run(['neb', '--local-only', '--orchestrator', 'https://elsewhere.example'], {orchestratorUrl: 'https://elsewhere.example'});
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Choose either --local-only/);
  const configure = fixture.run(['neb', 'configure']);
  assert.equal(configure.status, 0, configure.stderr);
  for (const [flag, key] of [['--help', 'help'], ['--version', 'version'], ['--emp', 'emp'], ['--rearm', 'rearm'], ['--print-mcp-tools', 'printMcpTools']]) {
    const result = fixture.run(['neb', flag], {}, {[key]: true});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
  }
});
