import { execFile } from 'node:child_process';
import { chmod, lstat, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { DeviceBroker } from '../../src/device/broker.js';
import { DeviceConnector } from '../../src/device/connector.js';
import type { DesktopLease } from '../../src/device/protocol.js';
import { createNebRuntime } from '../../src/device/runtime.js';
import { buildMcp } from '../../src/mcp/server.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';
import { buildServer, type AppContext } from '../../src/server.js';

let dir: string, stateFile: string, ledger: string, lock: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'neb-startup-'));
  stateFile = join(dir, 'device.json');
  ledger = stateFile + '.lease.json';
  lock = stateFile + '.lock';
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function fixture(url?: string, promptEnrollmentKey?: () => Promise<string>) {
  const broker = new DeviceBroker(ledger, async () => {}, () => false);
  const runtime = { broker, log: { info: vi.fn() }, status: vi.fn(), call: vi.fn(), close: vi.fn() };
  const connector = new DeviceConnector({ url, stateFile, runtime, promptEnrollmentKey });
  const connect = connector['connect'] = vi.fn(); // No outbound socket in these tests.
  return { broker, connector, connect, runtime };
}

describe('Neb device ledger startup', () => {
  it('keeps both identity writes and the ledger private without reusing old temporary files', async () => {
    const old = [stateFile + '.tmp', ledger + '.tmp'];
    for (const path of old) {
      await writeFile(path, 'pre-existing');
      await chmod(path, 0o644);
    }
    const snapshot = async () => ({
      identity: JSON.parse(await readFile(stateFile, 'utf8')),
      permissions: (await stat(stateFile)).mode & 0o777,
    });
    let initial: Awaited<ReturnType<typeof snapshot>> | undefined;
    vi.stubGlobal('fetch', async () => {
      initial = await snapshot();
      return Response.json({ device_id: 'test', connect_url: 'wss://example.test/device' });
    });
    const { connector } = fixture('https://example.test');
    try {
      await connector.start('key');
      const final = await snapshot();
      expect(initial?.identity.device_id).toBeUndefined();
      expect(initial?.identity.private_key).toContain('PRIVATE KEY');
      expect(final.identity).toMatchObject({ device_id: 'test', private_key: initial!.identity.private_key });
      if (process.platform !== 'win32') {
        expect(initial?.permissions).toBe(0o600);
        expect(final.permissions).toBe(0o600);
        expect((await stat(ledger)).mode & 0o777).toBe(0o600);
      }
      for (const path of old) expect(await readFile(path, 'utf8')).toBe('pre-existing');
    } finally { await connector.stop(); }
    expect((await readdir(dir)).sort()).toEqual(['device.json', 'device.json.lease.json', 'device.json.lease.json.tmp', 'device.json.tmp']);
  });

  it.skipIf(process.platform === 'win32')('does not follow pre-existing temporary symlinks when saving device state', async () => {
    const target = join(dir, 'unrelated');
    await writeFile(target, 'unchanged');
    for (const path of [stateFile, ledger]) await symlink(target, path + '.tmp');
    vi.stubGlobal('fetch', async () => Response.json({ device_id: 'test', connect_url: 'wss://example.test/device' }));
    const { connector } = fixture('https://example.test');
    try {
      await connector.start('key');
      for (const path of [stateFile, ledger]) {
        expect((await lstat(path)).isFile()).toBe(true);
        expect((await lstat(path + '.tmp')).isSymbolicLink()).toBe(true);
      }
      expect(await readFile(target, 'utf8')).toBe('unchanged');
    } finally { await connector.stop(); }
  });

  it.each([
    { mode: 'local-only', url: undefined, pending: ['interrupted'], uncertain: false },
    { mode: 'connected', url: 'https://example.test', pending: [], uncertain: true },
  ])('restores the ledger under one exclusive lock in $mode mode before local HTTP and MCP admission', async ({ url, pending, uncertain }) => {
    await writeFile(ledger, JSON.stringify({ fence: 7, pending, uncertain }));
    const fetch = vi.fn(async () => Response.json({ device_id: 'test', connect_url: 'wss://example.test/device' }));
    vi.stubGlobal('fetch', fetch);
    const { broker, connector, connect } = fixture(url);
    const desktop = new UnsharedDesktop('macos');
    const ctx: AppContext = {
      config: { ...defaults('neb'), backend: 'macos', sharedAssets: ['desktop'], exec: false, tokenFile: join(dir, 'token') },
      desktop, broker, log: pino({ level: 'silent' }), token: 'owner', version: 'test',
      a11y: null, ptyAvailable: false, updater: null, browser: null,
    };
    const app = await buildServer(ctx);
    const server = buildMcp(ctx, () => ({ id: 'local', kind: 'agent' }));
    const client = new Client({ name: 'local', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await expect(broker.withLocalControl(async () => {})).rejects.toMatchObject({ reason: 'permission_denied' });
      await connector.start(url ? 'key' : undefined);
      expect(connect).toHaveBeenCalledTimes(url ? 1 : 0);
      expect(fetch).toHaveBeenCalledTimes(url ? 1 : 0);
      if (!url) await expect(readFile(stateFile)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.parse(await readFile(ledger, 'utf8'))).toEqual({ fence: 8, pending: [], uncertain: true });
      await expect(connector.start()).rejects.toThrow('already started');
      const other = fixture(url ? undefined : 'https://example.test');
      await expect(other.connector.start()).rejects.toThrow('locked');
      await other.connector.stop();
      expect(other.runtime.close).not.toHaveBeenCalled();
      expect(await readFile(lock, 'utf8')).toBe(String(process.pid));
      expect(JSON.parse(await readFile(ledger, 'utf8')).fence).toBe(8);
      const response = await app.inject({ url: '/api/v1/screenshot', headers: { authorization: 'Bearer owner' } });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain('reconciliation');
      await server.connect(st);
      await client.connect(ct);
      const result = await client.callTool({ name: 'list_windows', arguments: {} });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('reconciliation') }] });
    } finally {
      await client.close(); await server.close(); await app.close(); await connector.stop(); await desktop.stop();
    }
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(ledger, 'utf8')).uncertain).toBe(true);
  });

  it('fails before creating an identity or requesting a one-time key if the ledger is invalid', async () => {
    await writeFile(ledger, '{}');
    const prompt = vi.fn(async () => 'unused');
    const { connector } = fixture('https://example.test', prompt);
    await expect(connector.start()).rejects.toThrow('invalid lease ledger');
    expect(prompt).not.toHaveBeenCalled();
    expect(await readFile(ledger, 'utf8')).toBe('{}');
    for (const path of [lock, stateFile]) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stops during pairing without consuming the key or unlocking an unfinished bootstrap', async () => {
    let finish!: (value: string) => void;
    const prompt = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { connector, connect } = fixture('https://example.test', prompt);
    const starting = connector.start();
    try {
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      const stopping = connector.stop();
      await expect(fixture().connector.start()).rejects.toThrow('locked');
      finish('unused');
      await Promise.all([starting, stopping]);
      expect(fetch).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { finish?.('unused'); await connector.stop(); }
  });

  it('keeps the identity locked until a local operation releases control', async () => {
    const { connector, broker, runtime } = fixture();
    await connector.start();
    const started = gate(), finish = gate();
    const work = broker.withLocalControl(async () => { started.open(); await finish.wait; });
    await started.wait;
    const stop = vi.spyOn(broker, 'stop');
    const stopping = connector.stop();
    try {
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(runtime.close).not.toHaveBeenCalled();
      await expect(broker.withLocalControl(async () => {})).rejects.toMatchObject({ reason: 'permission_denied' });
      await expect(fixture().connector.start()).rejects.toThrow('locked');
    } finally { finish.open(); await Promise.all([work, stopping]); }
    expect(runtime.close).toHaveBeenCalledOnce();
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['call', 'viewer'] as const)('drains an admitted %s click before closing MCP and unlocking', async action => {
    // Use the real in-memory MCP transport. Only the backend is a stand-in.
    const started = gate(), finish = gate();
    const desktop = new UnsharedDesktop('macos');
    Object.assign(desktop, { sessionStatus: async () => ({ state: 'available', session_id: 'test', session_generation: '1' }) });
    const status = desktop.status();
    status.features.input = { available: true };
    vi.spyOn(desktop, 'status').mockReturnValue(status);
    const click = vi.spyOn(desktop, 'pointerAction').mockImplementation(async () => {
      started.open();
      await finish.wait;
      return { delivery: 'foreground', pointer_moved: true, focus_changed: false, cursor: { x: 1, y: 2 } };
    });
    const ctx: AppContext = {
      config: { ...defaults('neb'), backend: 'macos', sharedAssets: ['desktop'], exec: false, tokenFile: join(dir, 'token') },
      desktop, log: pino({ level: 'silent' }), token: 'owner', version: 'test', a11y: null, ptyAvailable: false,
    };
    const runtime = createNebRuntime(ctx, stateFile);
    const broker = ctx.broker = runtime.broker;
    const connector = new DeviceConnector({ stateFile, runtime });
    const close = vi.spyOn(runtime, 'close');
    const disconnect = vi.spyOn(broker, 'disconnect');
    try {
      await connector.start();
      const lease = await broker.handle({ type: 'request', action: 'acquire', id: 'lease', caller_id: 'a', ttl_ms: 30_000 }, vi.fn()) as DesktopLease;
      const command = action === 'viewer' ? { action, sequence: 1 } : { action };
      const work = broker.handle({ type: 'request', ...command, name: 'click', id: action, caller_id: 'a',
        lease_id: lease.id, fence: lease.fence, arguments: { x: 1, y: 2 } }, runtime.call.bind(runtime));
      const result = Promise.allSettled([work]);
      await started.wait;
      const stopping = connector.stop();
      expect(connector.stop()).toBe(stopping);
      // Once disconnect has flushed its fence, only the active click should
      // still be keeping the runtime and the identity lock alive.
      await vi.waitFor(() => expect(disconnect.mock.settledResults[0]?.type).toBe('fulfilled'));
      expect(close).not.toHaveBeenCalled();
      await expect(fixture().connector.start()).rejects.toThrow('locked');
      const pending = await readFile(ledger, 'utf8');
      expect(JSON.parse(pending).pending).toEqual([action]);
      // A crash here must prevent either local or remote control on restart.
      const snapshot = ledger + '.crash';
      await writeFile(snapshot, pending);
      const restarted = new DeviceBroker(snapshot, async () => {}, () => true);
      await restarted.start();
      await expect(restarted.withLocalControl(vi.fn())).rejects.toThrow('reconciliation');
      await expect(restarted.handle({ type: 'request', action: 'acquire', id: 'next', caller_id: 'b', ttl_ms: 30_000 }, vi.fn()))
        .rejects.toThrow('reconciliation');
      await restarted.stop();
      finish.open();
      await stopping;
      expect(await result).toMatchObject([{ status: 'fulfilled', value: { content: [{ type: 'text' }] } }]);
      expect(click).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(JSON.parse(await readFile(ledger, 'utf8'))).toMatchObject({ pending: [], uncertain: false });
      await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { finish.open(); await connector.stop(); await desktop.stop(); }
  });

  it.each([false, true])('requires saved sharing consent before unattended startup (connected %s)', async connected => {
    const cli = fileURLToPath(new URL('../../src/neb/cli.ts', import.meta.url));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NEB_')));
    const sharing = join(dir, 'missing.json');
    const token = join(dir, 'token');
    // An empty token also blocks the old permissive startup before opening a desktop.
    await writeFile(token, '');
    await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', cli,
      '--token-file', token, '--connector-state-file', stateFile,
      ...(connected ? ['--orchestrator', 'https://example.test'] : [])],
    { env: { ...env, NEB_SHARING_FILE: sharing }, timeout: 10_000 })).rejects.toMatchObject({
      code: 1, stderr: expect.stringMatching(/choose what to share.*configure/),
    });
    expect(await readdir(dir)).toEqual(['token']);
  }, 15_000);

  it('prints the offline catalog without a listener, sharing consent, or setup side effects', async () => {
    const cli = fileURLToPath(new URL('../../src/neb/cli.ts', import.meta.url));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NEB_')));
    const sharing = join(dir, 'sharing.json');
    const guard = 'data:text/javascript,' + encodeURIComponent(
      "import { Server } from 'node:net'; Server.prototype.listen = () => { throw new Error('unexpected listener') }");
    const list = async () => {
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', guard, '--import', 'tsx', cli,
        '--sharing-file', sharing, '--token-file', join(dir, 'token'), '--connector-state-file', stateFile, '--print-mcp-tools'],
      { env, timeout: 10_000 });
      return JSON.parse(stdout).tools.map((t: { name: string }) => t.name);
    };
    expect(await list()).toEqual(expect.arrayContaining(['get_session', 'run_command', 'screenshot']));
    expect(await readdir(dir)).toEqual([]);
    await writeFile(sharing, JSON.stringify({ version: 1, assets: [] }));
    expect(await list()).toEqual(['get_session']);
    expect(await readdir(dir)).toEqual(['sharing.json']);
  }, 25_000);

  it('keeps an existing token out of startup output and the browser launch URL', async () => {
    const cli = fileURLToPath(new URL('../../src/neb/cli.ts', import.meta.url));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NEB_')));
    const sharing = join(dir, 'sharing.json');
    const tokenFile = join(dir, 'token');
    const consoleFile = join(dir, 'console');
    const secret = 'provisioned/secret+value';
    await writeFile(sharing, JSON.stringify({ version: 1, assets: [] }));
    await writeFile(tokenFile, secret + '\n', { mode: 0o400 });
    // Exercise --open without launching a browser on the test machine.
    const intercept = 'data:text/javascript,' + encodeURIComponent(`
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = childProcess.spawn;
      childProcess.spawn = (cmd, args, options) => {
        if (!['open', 'xdg-open', 'cmd'].includes(cmd)) return spawn(cmd, args, options);
        process.stdout.write('browser=' + args.at(-1) + '\\n');
        setImmediate(() => process.emit('SIGTERM'));
        return { on() {}, unref() {} };
      };
      syncBuiltinESMExports();
    `);
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      '--import', intercept, '--import', 'tsx', cli, '--open', '--port', '0',
      '--sharing-file', sharing, '--token-file', tokenFile, '--connector-state-file', stateFile,
    ], { env: { ...env, OZWELL_COMPUTER_CONSOLE: consoleFile }, timeout: 10_000 });
    const mirrored = await readFile(consoleFile, 'utf8');
    for (const output of [stdout, stderr, mirrored]) {
      expect(output).not.toContain(secret);
      expect(output).not.toContain(encodeURIComponent(secret));
    }
    expect(stdout).toMatch(/^browser=http:\/\/127\.0\.0\.1:\d+\/$/m);
    expect(await readFile(tokenFile, 'utf8')).toBe(secret + '\n');
  }, 15_000);

  it('restores local-only state before binding the CLI listener and unlocks on listen failure', async () => {
    const busy = createServer();
    await new Promise<void>(resolve => busy.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = busy.address() as { port: number };
      const sharing = join(dir, 'sharing.json');
      await writeFile(sharing, JSON.stringify({ version: 1, assets: [] }));
      await writeFile(ledger, JSON.stringify({ fence: 9, pending: ['work'] }));
      const cli = fileURLToPath(new URL('../../src/neb/cli.ts', import.meta.url));
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NEB_')));
      await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', cli, '--port', String(port),
        '--sharing-file', sharing, '--token-file', join(dir, 'token'), '--connector-state-file', stateFile],
      { env, timeout: 10_000 })).rejects.toMatchObject({ stderr: expect.stringContaining('EADDRINUSE') });
      expect(JSON.parse(await readFile(ledger, 'utf8'))).toMatchObject({ pending: [], uncertain: true });
      for (const path of [lock, stateFile]) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { busy.close(); }
  }, 15_000);
});
