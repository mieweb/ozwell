// Run from an isolated npm installation of the candidate CLI, Neb and Orchestrator tarballs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = await mkdtemp(join(tmpdir(), 'ozwell-packed-'));
const install = process.cwd();
const hosts = [];
const token = randomBytes(32).toString('hex');
const mode = process.argv[2] || 'shell';
assert(['shell', 'locked', 'available', 'transition'].includes(mode), 'Expected shell, locked, available or transition');
const windows = process.platform === 'win32';
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ORCHESTRATOR_|NEB_|OZWELL_|PROVIDER_URI$|DATABASE_URL$|TOOL_CATALOG$|DEPLOYMENT_MODE$|OTEL_)/i.test(name)));

async function port() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function launch(command, args, env) {
  const child = spawn(command, args, { cwd: install, env: { ...cleanEnv, ...env }, detached: !windows, stdio: 'ignore' });
  const finished = new Promise(resolve => child.once('close', resolve));
  child.on('error', error => { child.startFailure = error; });
  hosts.push({ child, finished });
  return child;
}

async function until(check, child, description) {
  for (let n = 0; n < 160; n++) {
    if (child.startFailure) throw child.startFailure;
    assert(child.exitCode === null && child.signalCode === null, description + ': process exited before it was ready');
    const result = await check();
    if (result) return result;
    await sleep(250);
  }
  throw Error('Timed out waiting for ' + description);
}

async function stop({ child, finished }) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', timeout: 15000 });
  else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
  if (await Promise.race([finished.then(() => true), sleep(5000, false, { ref: false })])) return;
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
  await finished;
}

async function checkParserDiagnostics(runtime) {
  const commands = [
    [runtime],
    [resolve('node_modules/ozwell/bin/ozwell.mjs'), 'neb'],
    [resolve('node_modules/ozwell/bin/neb.mjs')],
  ];
  const token = join(root, 'empty-token');
  await writeFile(token, ''); // keep even a regressed binary from starting a desktop
  const env = { ...cleanEnv, NEB_SHARING_FILE: join(root, 'missing-policy'), NEB_TOKEN_FILE: token };
  let diagnostic;
  for (const command of commands) {
    const result = spawnSync(process.execPath, [...command, '--unknown'], { env: cleanEnv, encoding: 'utf8', timeout: 15000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /unknown flag: --unknown[\s\S]*Usage: neb/);
    diagnostic ??= result.stderr;
    assert.equal(result.stderr, diagnostic);
    const local = command[0] === runtime ? command : [...command, '--local-only'];
    const fresh = spawnSync(process.execPath, local, { env, encoding: 'utf8', timeout: 15000 });
    if (fresh.error) throw fresh.error;
    assert.equal(fresh.status, 1, fresh.stderr);
    assert.match(fresh.stderr, /choose what to share.*configure/);
  }
  await assert.rejects(access(env.NEB_SHARING_FILE), { code: 'ENOENT' });
}

try {
  const nebDir = join(install, 'node_modules/@mieweb/neb');
  const manifest = JSON.parse(await readFile(join(nebDir, 'package.json'), 'utf8'));
  for (const file of [...Object.values(manifest.bin), ...Object.values(manifest.exports), 'dist/web/static/native.js', 'dist/web/static/native.css']) {
    if (!file.includes('*')) await access(join(nebDir, file));
  }
  await checkParserDiagnostics(join(nebDir, manifest.exports['./cli']));
  const orchPort = Number(process.env.PACKED_TEST_PORT) || await port();
  const provider = process.env.PACKED_X11_PROVIDER_URI;
  if (provider) assert(provider.startsWith('docker:///') && new URL(provider).searchParams.has('image'), 'Use a local Docker test image for VM acceptance');
  const origin = 'http://127.0.0.1:' + orchPort;
  const service = launch(process.execPath, [resolve('node_modules/@mieweb/ozwell-orchestrator/bin/ozwell-orchestrator')], {
    ...(provider ? {PROVIDER_URI:provider,ORCHESTRATOR_PROVIDER_MODULE:process.env.PACKED_X11_PROVIDER_MODULE}:{}),
    ORCHESTRATOR_TOKEN: token, ORCHESTRATOR_HOST: '127.0.0.1', ORCHESTRATOR_PORT: String(orchPort),
    ORCHESTRATOR_PUBLIC_URL: origin, ORCHESTRATOR_DEVICE_MODE: 'true', ORCHESTRATOR_DATA_DIR: root,
  });
  await until(() => fetch(origin + '/health').then(r => r.status === 204, () => false), service, 'packaged Orchestrator');
  const request = (path, body, agent = 'first') => fetch(origin + '/api/v1/devices' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'x-ozwell-user-id': 'packaged-owner', 'x-ozwell-agent-name': agent,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: JSON.stringify(body),
  });
  const issued = await request('/enrollment', {});
  assert.equal(issued.status, 200);
  const link = origin + '/pair/' + (await issued.json()).token;
  const policy = join(root, 'sharing.json');
  await writeFile(policy, JSON.stringify({ version: 1, assets: mode === 'shell' ? ['shell'] : ['desktop','shell'], fs_root: root }), { mode: 0o600 });
  const npx = windows ? process.execPath : 'npx';
  const npxArgs = windows ? [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js')] : [];
  const neb = launch(npx, [...npxArgs, '--offline', 'ozwell', 'neb', link], {
    ...(mode === 'transition' && process.env.PACKED_TEST_CUA_SOCKET ? { NEB_CUA_SOCKET: process.env.PACKED_TEST_CUA_SOCKET } : {}),
    NEB_SHARING_FILE: policy, NEB_TOKEN_FILE: join(root, 'token'), NEB_EMP_FILE: join(root, 'emp'), NEB_OPEN: 'false',
    NEB_CONNECTOR_STATE_FILE: join(root, 'identity.json'), NEB_PORT: String(await port()), NEB_DEVICE_NAME: 'packaged-test',
  });
  const device = await until(async () => (await (await request('')).json()).devices.find(d => d.online && d.status), neb, 'npx ozwell neb enrollment');
  const id = '/' + device.device_id;
  assert.equal(JSON.parse(await readFile(join(root, 'identity.json'), 'utf8')).device_id, device.device_id);
  assert.equal(device.status.shell_available, true);
  // Git Bash on Windows also provides an MSYS whoami. Ask the OS for the actual provisioning account.
  const whoami = windows ? '& "$env:SystemRoot\\System32\\whoami.exe"' : 'whoami';
  const shell = await request(id + '/call', { name:'run_command', arguments:{ command:whoami, timeout_ms:15000 } });
  assert.equal(shell.status, 200);
  const call = await shell.json();
  assert(!call.isError, 'shared shell failed');
  const result = JSON.parse(call.content[0].text);
  const diagnostic = String(result.stderr ?? '').replaceAll(token, '[redacted]').replaceAll(link, '[redacted]').slice(0, 1024);
  assert.equal(result.exit_code, 0, `Shared shell identity check failed (exit ${result.exit_code}): ${diagnostic}`);
  assert.equal(result.stdout.trim().split('\\').at(-1).toLowerCase(), userInfo().username.split('\\').at(-1).toLowerCase());
  if (mode === 'transition') {
    const { checkLockTransition } = await import('./check-lock-transition.mjs');
    await checkLockTransition(origin, token, device.device_id, whoami);
  } else {
    const acquired = await request(id + '/acquire', {});
    if (mode === 'available') {
      assert.equal(acquired.status, 200);
      const { id: lease_id, fence } = await acquired.json();
      assert.equal((await request(id + '/acquire', {}, 'second')).status, 403);
      const desktop = await request(id + '/call', { name:'list_windows', lease_id, fence });
      assert.equal(desktop.status, 200);
      assert(!(await desktop.json()).isError, 'desktop read failed');
      assert.equal((await request(id + '/release', { lease_id, fence })).status, 200);
    } else {
      if (mode === 'locked') assert.equal(device.status.session.state, 'locked');
      assert.equal(device.status.desktop_available, false);
      assert.equal(acquired.status, 403);
    }
  }
  console.log('Packed npx ozwell neb paired on ' + process.platform + '/' + process.arch + '; shell ran as the provisioning user; desktop mode: ' + mode);
  if (provider) {
    const { checkProvisionedDesktop } = await import('./check-provisioned-desktop.mjs');
    await checkProvisionedDesktop(origin, token, request);
  }
} finally {
  for (const host of hosts.reverse()) await stop(host);
  await rm(root, { recursive:true, force:true, maxRetries:5 });
}
