import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import pino from 'pino';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { DesktopBackend } from '../../src/backend.js';
import { defaults, loadConfig } from '../../src/config.js';
import { createNebRuntime } from '../../src/device/runtime.js';
import { buildServer, type AppContext } from '../../src/server.js';
import { buildMcp } from '../../src/mcp/server.js';
import { allowsTool, ASSETS, type Asset } from '../../src/neb/assets.js';
import { configureSharing, loadSharing } from '../../src/neb/sharing.js';
import { chooseAssets } from '../../src/neb/menu.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function directory() { const dir = await mkdtemp(join(tmpdir(), 'neb-assets-')); dirs.push(dir); return dir; }
const auth = { authorization: 'Bearer test-owner' };

describe('computer and Neb installation choices', () => {
  it.each([
    ['neb', 'ozwell_neb_token', 'ozwell_computer_token'],
    ['computer', 'ozwell_computer_token', 'ozwell_neb_token'],
  ] as const)('keeps %s browser authentication independent on the same host', async (service, own, other) => {
    const dir = await directory();
    const desktop = new UnsharedDesktop('macos');
    const app = await buildServer({
      config: { ...defaults(service), tokenFile: join(dir, 'token'), fsRoot: dir },
      desktop, log: pino({ level: 'silent' }), token: 'test-owner', version: 'test', a11y: null, ptyAvailable: false, updater: null, browser: null,
    });
    try {
      const login = await app.inject('/?token=test-owner');
      expect(login.statusCode).toBe(302);
      expect(login.headers['set-cookie']).toBe(`${own}=test-owner; HttpOnly; SameSite=Lax; Path=/`);
      const session = (cookie: string) => app.inject({ url: '/api/v1/session', headers: { cookie } });
      expect((await session(`${other}=test-owner`)).statusCode).toBe(401);
      expect((await session(`${other}=other-token; ${own}=test-owner`)).statusCode).toBe(200);
      expect(app.swagger()).toMatchObject({ components: { securitySchemes: { cookie: { in: 'cookie', name: own } } } });
    } finally { await app.close(); await desktop.stop(); }
  });

  it('keeps independent names, ports, credentials and environment namespaces', () => {
    const computer = loadConfig({ OZWELL_COMPUTER_PORT: '8083', NEB_PORT: '2068' }).config;
    const neb = loadConfig({ OZWELL_COMPUTER_PORT: '8083', OZWELL_COMPUTER_TOKEN: 'vm-only', NEB_PORT: '2068' }, [], 'neb').config;
    expect(computer).toMatchObject({ service: 'computer', backend: 'x11', port: 8083 });
    expect(neb).toMatchObject({ service: 'neb', port: 2068, sharedAssets: [...ASSETS] });
    expect(neb.token).toBeUndefined();
    expect(neb.tokenFile).not.toBe(computer.tokenFile);
    expect(defaults().port).toBe(8080);
    expect(defaults('neb').port).toBe(2069);
    expect(() => loadConfig({}, ['--exec'], 'neb')).toThrow('configure');
    expect(() => loadConfig({ NEB_EXEC: 'true' }, [], 'neb')).toThrow('configure');
    expect(() => loadConfig({}, ['--spawn-xvfb'], 'neb')).toThrow('actual devices');
    expect(() => loadConfig({}, ['--no-auth'], 'neb')).toThrow('authentication');
  });

  it('defaults all assets on, persists opt-outs exactly, and rejects malformed policy', async () => {
    const dir = await directory(); const path = join(dir, 'sharing.json');
    expect((await loadSharing(path)).assets).toEqual([...ASSETS]);
    await configureSharing(['--share', 'shell', '--sharing-file', path]);
    expect((await loadSharing(path)).assets).toEqual(['shell']);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await configureSharing(['--share', 'none', '--sharing-file', path]);
    expect((await loadSharing(path)).assets).toEqual([]);
    const saved = await readFile(path, 'utf8');
    await expect(configureSharing(['--share', 'desktop,unknown', '--sharing-file', path])).rejects.toThrow('Choose');
    expect(await readFile(path, 'utf8')).toBe(saved);
    await expect(configureSharing(['--share', 'shell', '--fs-root', dir, '--sharing-file', path])).rejects.toThrow('files');
  });

  it('offers checkboxes initially checked, supports keyboard toggles and keeps saved choices', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() }) as unknown as ReadStream;
    const output = Object.assign(new PassThrough(), { isTTY: true }) as unknown as WriteStream;
    let drawn = ''; output.on('data', data => { drawn += data; });
    const pending = chooseAssets([...ASSETS], '/shared', input, output);
    expect(drawn.match(/\[x\]/g)).toHaveLength(3);
    input.emit('keypress', ' ', { name: 'space' }); // opt out of desktop
    input.emit('keypress', '', { name: 'down' });
    input.emit('keypress', '', { name: 'down' });
    input.emit('keypress', ' ', { name: 'space' }); // opt out of files
    input.emit('keypress', '\r', { name: 'return' });
    expect(await pending).toEqual(['shell']);
    const again = chooseAssets(['shell'], '/shared', input, output);
    input.emit('keypress', '\r', { name: 'return' });
    expect(await again).toEqual(['shell']);
    const cancelled = chooseAssets(['shell'], '/shared', input, output);
    input.emit('keypress', '', { name: 'escape' });
    await expect(cancelled).rejects.toThrow('cancelled');
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  });
});

describe('Neb enforces owner choices on all local transports', () => {
  it.each([[], ['shell'], ['files'], ['desktop']] as Asset[][])('exposes only selected assets %j', async (...selected: Asset[]) => {
    const dir = await directory();
    const desktop = new UnsharedDesktop('macos');
    const ctx: AppContext = {
      config: { ...defaults('neb'), sharedAssets: selected, exec: selected.includes('shell') || selected.includes('files'), tokenFile: join(dir, 'token'), fsRoot: dir, strictResponses: true },
      desktop, log: pino({ level: 'silent' }), token: 'test-owner', version: 'test', a11y: null, ptyAvailable: false, updater: null, browser: null,
    };
    const app = await buildServer(ctx);
    const server = buildMcp(ctx, () => ({ id: 'tester', name: 'tester', kind: 'agent' }));
    const client = new Client({ name: 'owner-policy-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(st); await client.connect(ct);
      const names = (await client.listTools()).tools.map(tool => tool.name);
      expect(names).toContain('get_session');
      expect(names.includes('screenshot')).toBe(selected.includes('desktop'));
      expect(names.includes('run_command')).toBe(selected.includes('shell'));
      expect(names.includes('read_file')).toBe(selected.includes('files'));
      expect(names).not.toContain('update_computer');
      const caps = await app.inject({ url: '/api/v1/capabilities', headers: auth });
      expect(caps.statusCode).toBe(200);
      expect(caps.json().features.exec.available).toBe(selected.includes('shell'));
      expect(caps.json().features.files.available).toBe(selected.includes('files'));
      const session = (await app.inject({ url: '/api/v1/session', headers: auth })).json();
      expect(session.shared_assets).toEqual(selected);
      if (!selected.includes('desktop')) {
        for (const url of ['/api/v1/screenshot', '/api/v1/windows', '/api/v1/clipboard', '/websockify']) expect((await app.inject({ url, headers: auth })).statusCode, url).toBe(403);
        expect((await app.inject('/health')).statusCode).toBe(204);
      }
      if (!selected.includes('shell')) {
        expect((await app.inject({ method: 'POST', url: '/api/v1/exec', headers: auth, payload: { cmd: 'never-run' } })).statusCode).toBe(403);
        expect((await app.inject({ url: '/api/v1/pty', headers: auth })).statusCode).toBe(403);
        expect((await app.inject({ url: '/api/v1/exec/jobs', headers: auth })).statusCode).toBe(403);
      }
      if (!selected.includes('files')) {
        for (const url of ['/api/v1/fs?path=/', '/files/example?sig=irrelevant']) expect((await app.inject({ url, headers: auth })).statusCode, url).toBe(403);
      } else {
        const result = await client.callTool({ name: 'write_file', arguments: { path: 'selected.txt', content: 'owned files only' } });
        expect(result.isError).not.toBe(true);
        expect(await readFile(join(dir, 'selected.txt'), 'utf8')).toBe('owned files only');
      }
      for (const url of ['/api/v1/logs/entries', '/api/v1/traces', '/api/v1/events', '/api/v1/browser/cookies', '/api/v1/metrics']) expect((await app.inject({ url, headers: auth })).statusCode, url).toBe(403);
    } finally { await client.close(); await server.close(); await app.close(); await desktop.stop(); }
  });
});

describe('Neb application launch permissions', () => {
  it.each<{ assets: Asset[]; exec: boolean; allowed: boolean }>([
    { assets: ['desktop', 'files'], exec: true, allowed: false },
    { assets: ['desktop', 'shell'], exec: false, allowed: false },
    { assets: ['shell'], exec: true, allowed: false },
    { assets: ['desktop', 'shell'], exec: true, allowed: true },
  ])(
    'enforces desktop, shell and exec for X11 launches (assets=$assets, exec=$exec)', async ({ assets, exec, allowed }) => {
      const dir = await directory();
      const desktop: DesktopBackend = new UnsharedDesktop('x11');
      desktop.sessionStatus = async () => ({ state: 'available', session_id: 'test', session_generation: '1' });
      const launch = vi.spyOn(desktop, 'launchApp').mockResolvedValue({ pid: 42 });
      const open = vi.spyOn(desktop, 'open').mockResolvedValue({ pid: 43 });
      const ctx: AppContext = {
        config: { ...defaults('neb'), backend: 'x11', sharedAssets: assets, exec, tokenFile: join(dir, 'token'), fsRoot: dir },
        desktop, log: pino({ level: 'silent' }), token: 'test-owner', version: 'test', a11y: null, ptyAvailable: false,
      };
      const runtime = createNebRuntime(ctx, join(dir, 'device'));
      ctx.broker = runtime.broker;
      await runtime.broker.start();
      const app = await buildServer(ctx);
      const server = buildMcp(ctx, () => ({ name: 'tester', kind: 'agent' }));
      const client = new Client({ name: 'launch-test', version: '1' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(st); await client.connect(ct);
        const args = { command: 'fixture', args: ['sample'] };
        const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth, payload });
        expect((await post('/api/v1/apps/launch', args)).statusCode).toBe(allowed ? 200 : 403);
        expect((await post('/api/v1/open', { target: 'sample' })).statusCode).toBe(allowed ? 200 : 403);
        expect(open).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect((await client.listTools()).tools.some(tool => tool.name === 'launch_app')).toBe(allowed);
        expect((await runtime.status()).tools.includes('launch_app')).toBe(allowed);
        const call = { name: 'launch_app', arguments: args };
        expect((await client.callTool(call)).isError === true).toBe(!allowed);
        expect(launch).toHaveBeenCalledTimes(allowed ? 2 : 0);
        if (assets.includes('desktop')) {
          const request = { type: 'request', caller_id: 'routed' } as const;
          const execute = vi.fn(runtime.call.bind(runtime));
          await runtime.broker.handle({ ...request, id: 'lease', action: 'acquire', ttl_ms: 30_000 }, execute);
          const lease = runtime.broker.current()!;
          const routed = runtime.broker.handle({ ...request, id: 'launch', action: 'call', ...call, lease_id: lease.id, fence: lease.fence }, execute);
          if (allowed) await expect(routed).resolves.toHaveProperty('content');
          else await expect(routed).rejects.toMatchObject({ reason: 'permission_denied' });
          expect(execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
          expect(launch).toHaveBeenCalledTimes(allowed ? 3 : 0);
        }
      } finally {
        await client.close(); await server.close(); await app.close();
        await runtime.broker.stop(); await runtime.close?.(); await desktop.stop();
      }
    },
  );

  it.each(['macos', 'windows'] as const)('keeps unsupported %s launch out of Neb tool inventory', backend => {
    expect(allowsTool({ ...defaults('neb'), backend }, 'launch_app')).toBe(false);
  });
});
