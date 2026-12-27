import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Computer, Provider } from '../src/providers/types.ts';
import { InstanceClient } from '../src/instance-client.ts';
import { buildDeviceServer } from '../src/device-server.ts';
import { createNebRuntime } from '../../neb/src/device/runtime.ts';
import { DeviceConnector } from '../../neb/src/device/connector.ts';
import { Desktop } from '../../neb/src/desktop.ts';
import type { DesktopBackend } from '../../neb/src/backend.ts';
import { defaults } from '../../neb/src/config.ts';
import { buildServer, type AppContext } from '../../neb/src/server.ts';
import type { DesktopSessionStatus } from '../../neb/src/session.ts';
import type { Asset } from '../../neb/src/neb/assets.ts';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(assets: Asset[] = ['desktop', 'shell', 'files'], pairing: 'file' | 'terminal' | 'link' | 'provider' = 'file') {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-device-loop-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  let allocation: Computer | undefined, grant: string | undefined;
  const provider: Provider = {
    scheme: 'memory', list: async () => allocation ? [allocation] : [], listAll: async () => [],
    get: async id => allocation?.id === id ? allocation : null, start: vi.fn(), destroy: vi.fn(),
    create: async ({ id, owner, enrollment }) => {
      grant = enrollment!.token;
      allocation = { id: id!, owner: owner.id, status: 'running', stopped: false };
      return allocation;
    },
  };
  const legacy = pairing === 'provider' ? { provider, readyTimeoutMs: 0, version: 'test', client: new InstanceClient(),
    catalog: [{ name: 'click', inputSchema: { type: 'object' as const, properties: { x: { type: 'number' }, y: { type: 'number' } } } }] } : undefined;
  const server = await buildDeviceServer({ token: 'pilot-secret', databasePath: join(dir, 'registry.sqlite'), version: 'test', legacy });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(() => server.app.close());
  const origin = `http://127.0.0.1:${(server.app.server.address() as { port: number }).port}`;
  const headers = (agent = 'a') => ({ authorization: 'Bearer pilot-secret', 'x-ozwell-user-id': 'owner', 'x-ozwell-agent-name': agent });
  const mcp = async (agent: string) => {
    const client = new Client({ name: agent, version: 'test' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: headers(agent) } }));
    cleanups.push(() => client.close());
    return client;
  };
  let key: string;
  if (pairing === 'provider') {
    const created = await (await mcp('provisioner')).callTool({ name: 'create_computer', arguments: {} });
    expect(created.isError).not.toBe(true);
    expect(grant).toBeTypeOf('string');
    key = grant!;
  } else {
    const enroll = await server.app.inject({ method: 'POST', url: '/api/v1/devices/enrollment', headers: headers(), payload: {} });
    expect(enroll.statusCode).toBe(200);
    key = enroll.json().token;
  }
  const enrollmentTokenFile = pairing === 'file' ? join(dir, 'enrollment') : undefined;
  if (enrollmentTokenFile) await writeFile(enrollmentTokenFile, key, { mode: 0o600 });
  const promptEnrollmentKey = vi.fn(async () => key);
  const log = pino({ level: 'silent' });
  let state: DesktopSessionStatus['state'] = 'available';
  const desktop: DesktopBackend = new Desktop(':fixture', log);
  const nativeSession = vi.fn(async () => ({ state, session_id: 'fixture-login', session_generation: 'login-1' }));
  const nativeStart = vi.fn(async () => { throw new Error('This test never starts a native desktop'); });
  desktop.sessionStatus = nativeSession;
  desktop.start = nativeStart;
  const pointer = vi.fn(async () => ({ delivery: 'foreground' as const, pointer_moved: false, focus_changed: false, cursor: { x: 1, y: 2 } }));
  desktop.pointerAction = pointer;
  const ctx: AppContext = {
    config: { ...defaults(), service: 'neb', sharedAssets: assets, exec: assets.includes('shell') || assets.includes('files'), fsRoot: dir, tokenFile: join(dir, 'token') }, desktop, log, token: 'local-only',
    a11y: null, browser: null, updater: null, ptyAvailable: false, version: 'test',
  };
  const runtime = createNebRuntime(ctx, join(dir, 'identity.json'), 'loopback-computer');
  ctx.broker = runtime.broker;
  const computer = await buildServer(ctx); await computer.ready();
  cleanups.push(async () => { await computer.close(); await desktop.stop(); });
  const options = { url: origin, stateFile: join(dir, 'identity.json'), enrollmentTokenFile,
    promptEnrollmentKey: pairing === 'terminal' ? promptEnrollmentKey : undefined, name: 'loopback-computer', runtime };
  const connector = new DeviceConnector(options);
  await connector.start(pairing === 'link' || pairing === 'provider' ? key : undefined); cleanups.push(() => connector.stop());
  let id = '';
  await vi.waitFor(() => {
    const devices = server.hub.list('owner');
    expect(devices).toHaveLength(1); expect(devices[0].status).toBeTruthy(); expect(devices[0].online).toBe(true);
    id = devices[0].device_id;
  });
  const invoke = (action: string, body: Record<string, unknown>, agent = 'a') => server.app.inject({ method: 'POST', url: `/api/v1/devices/${id}/${action}`, headers: headers(agent), payload: body });
  return { server, origin, headers, id, mcp, allocation, invoke, pointer, connector, nativeSession, nativeStart, dir, key, options, promptEnrollmentKey, setState: (next: DesktopSessionStatus['state']) => { state = next; } };
}

describe('real connector to orchestrator to computer MCP', () => {
  it('asks for the one-time key only on initial interactive pairing and reconnects to the same owner', async () => {
    const f = await fixture([], 'terminal');
    expect(f.promptEnrollmentKey).toHaveBeenCalledExactlyOnceWith(f.origin);
    expect(await readFile(f.options.stateFile, 'utf8')).not.toContain(f.key);
    await f.connector.stop();
    await vi.waitFor(() => expect(f.server.hub.list('owner')[0].online).toBe(false));

    const restarted = new DeviceConnector(f.options);
    await restarted.start();
    cleanups.push(() => restarted.stop());
    await vi.waitFor(() => expect(f.server.hub.list('owner')).toMatchObject([{ device_id: f.id, online: true }]));
    expect(f.promptEnrollmentKey).toHaveBeenCalledTimes(1);
  });

  it('drains the receipt limit, delivers earlier work and automatically reconnects without replay', async () => {
    const f = await fixture([]);
    const runtime = f.options.runtime;
    const prior = f.server.hub.status('owner', f.id).connection_id;
    for (let i = 0; i < 2046; i++) {
      await runtime.broker.handle({ type: 'request', action: 'call', id: String(i), caller_id: 'fixture', name: 'get_session', arguments: {} }, async () => true);
    }
    let finish!: (result: unknown) => void;
    const call = vi.spyOn(runtime, 'call').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ receipt: 'last' });
    const request = () => f.server.hub.request('owner', f.id, { action: 'call', caller_id: 'owner/a', name: 'get_session', arguments: {} });
    const first = request();
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    await expect(request()).resolves.toEqual({ receipt: 'last' });
    await expect(request()).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(f.server.hub.status('owner', f.id).connection_id).toBe(prior);
    finish({ receipt: 'first' });
    await expect(first).resolves.toEqual({ receipt: 'first' });
    await vi.waitFor(async () => {
      const device = f.server.hub.status('owner', f.id);
      expect(device.online).toBe(true);
      expect(device.connection_id).not.toBe(prior);
      await expect(request()).resolves.toHaveProperty('content');
    }, { timeout: 4000 });
    expect(call).toHaveBeenCalledTimes(3);
    expect(runtime.broker.draining).toBe(false);
  });

  it('reopens the same launcher with a spent key and rejects a different pairing without changing the identity', async () => {
    const f = await fixture([], 'link');
    const saved = await readFile(f.options.stateFile, 'utf8');
    expect(saved).not.toContain(f.key);
    await f.connector.stop();
    const newLink = f.server.store.issueEnrollment('another-owner');
    await expect(new DeviceConnector(f.options).start(newLink.token)).rejects.toThrow('already paired');
    await expect(new DeviceConnector({ ...f.options, url: 'https://different.example' }).start(f.key)).rejects.toThrow('different orchestrator');
    expect(await readFile(f.options.stateFile, 'utf8')).toBe(saved);
    expect(f.server.hub.list('another-owner')).toHaveLength(0);
    const restarted = new DeviceConnector(f.options);
    await restarted.start(f.key); cleanups.push(() => restarted.stop());
    await vi.waitFor(() => expect(f.server.hub.list('owner')).toMatchObject([{ device_id: f.id, online: true }]));
  });

  it('uses the enrolled key, enforces caller leases locally and preserves computer results', async () => {
    const f = await fixture();
    const acquired = await f.invoke('acquire', { ttl_ms: 60_000 }); expect(acquired.statusCode).toBe(200);
    const lease = acquired.json();
    expect((await f.invoke('acquire', {}, 'b')).statusCode).toBe(403);
    expect((await f.invoke('call', { name: 'click', arguments: { x: 1, y: 2 }, lease_id: lease.id, fence: lease.fence }, 'b')).statusCode).toBe(403);
    const result = await f.invoke('call', { name: 'click', arguments: { x: 1, y: 2 }, lease_id: lease.id, fence: lease.fence });
    expect(result.statusCode).toBe(200); expect(result.json().isError).not.toBe(true);
    expect(f.pointer).toHaveBeenCalledTimes(1);
    expect((await f.invoke('release', { lease_id: lease.id, fence: lease.fence })).statusCode).toBe(200);
    const other = await f.invoke('acquire', {}, 'b'); expect(other.statusCode).toBe(200);
    expect(other.json().fence).toBeGreaterThan(lease.fence);
    const badUser = await f.server.app.inject({ url: `/api/v1/devices/${f.id}`, headers: { ...f.headers(), 'x-ozwell-user-id': 'other' } });
    expect(badUser.statusCode).toBe(404);
  });

  it('routes the VM alias and generic device calls through one local lease', async () => {
    const f = await fixture(['desktop'], 'provider');
    const instance_id = f.allocation!.id;
    expect(f.server.hub.list('owner')[0]).toMatchObject({ instance_id, device_id: f.id });
    const a = await f.mcp('a'), b = await f.mcp('b');
    const alias = (await b.listTools()).tools.find(tool => tool.name === 'click');
    expect(alias?.inputSchema.properties).toMatchObject({
      instance_id: { type: 'string' }, lease_id: { type: 'string' }, fence: { type: 'integer' },
    });
    const lease = (await f.invoke('acquire', {})).json();
    const args = { instance_id, x: 1, y: 2, lease_id: lease.id, fence: lease.fence };
    expect((await b.callTool({ name: 'click', arguments: args })).isError).toBe(true);
    expect(f.pointer).not.toHaveBeenCalled();
    expect((await a.callTool({ name: 'click', arguments: args })).isError).not.toBe(true);
    expect(f.pointer).toHaveBeenCalledTimes(1);
    expect((await f.invoke('release', { lease_id: lease.id, fence: lease.fence })).statusCode).toBe(200);
    expect((await a.callTool({ name: 'click', arguments: args })).isError).toBe(true);
    expect((await f.invoke('acquire', {}, 'b')).statusCode).toBe(200);
  });

  it('reports a locked desktop and still runs enabled shell as the daemon account', async () => {
    const f = await fixture(); f.setState('locked');
    const session = await f.invoke('call', { name: 'get_session' });
    expect(session.statusCode).toBe(200);
    const text = session.json().content[0].text;
    expect(JSON.parse(text)).toMatchObject({ state: 'locked', shell_available: true });
    expect((await f.invoke('acquire', {})).statusCode).toBe(403);
    const shell = await f.invoke('call', { name: 'run_command', arguments: { command: 'whoami', wait_ms: 5000, timeout_ms: 10_000 } });
    expect(shell.statusCode).toBe(200); expect(shell.json().isError).not.toBe(true);
    expect(JSON.parse(shell.json().content[0].text)).toMatchObject({ state: 'exited', exit_code: 0 });
    expect(f.pointer).not.toHaveBeenCalled();
  });

  it('advertises and executes shell-only sharing without starting or probing a desktop', async () => {
    const f = await fixture(['shell']);
    const inventory = f.server.hub.list('owner')[0].status!;
    expect(inventory).toMatchObject({ shared_assets: ['shell'], desktop_available: false, shell_available: true, files_available: false, session: { state: 'unavailable' } });
    expect(inventory.tools).toEqual(expect.arrayContaining(['get_session', 'run_command', 'command_output']));
    expect(inventory.features).toBeUndefined();
    for (const name of ['screenshot', 'get_ui_tree', 'read_file', 'write_file']) expect(inventory.tools).not.toContain(name);
    const session = await f.invoke('call', { name: 'get_session' });
    expect(JSON.parse(session.json().content[0].text)).toMatchObject({ state: 'unavailable', shared_assets: ['shell'], desktop_available: false, shell_available: true, files_available: false });
    const shell = await f.invoke('call', { name: 'run_command', arguments: { command: 'whoami', wait_ms: 5000, timeout_ms: 10_000 } });
    expect(shell.statusCode).toBe(200);
    expect(shell.json().isError).not.toBe(true);
    expect(JSON.parse(shell.json().content[0].text)).toMatchObject({ state: 'exited', exit_code: 0 });
    expect((await f.invoke('acquire', {})).statusCode).toBe(403);
    const unsharedFile = await f.invoke('call', { name: 'read_file', arguments: { path: join(f.dir, 'anything') } });
    expect(unsharedFile.statusCode).toBe(422); expect(unsharedFile.json().error.reason).toBe('feature_unsupported');
    expect(f.nativeStart).not.toHaveBeenCalled();
    expect(f.nativeSession).not.toHaveBeenCalled();
    expect(f.pointer).not.toHaveBeenCalled();
  });

  it('advertises files-only sharing and refuses shell or desktop commands', async () => {
    const f = await fixture(['files']);
    const inventory = f.server.hub.list('owner')[0].status!;
    expect(inventory).toMatchObject({ shared_assets: ['files'], desktop_available: false, shell_available: false, files_available: true });
    expect(inventory.tools).toEqual(expect.arrayContaining(['get_session', 'read_file', 'write_file']));
    expect(inventory.tools).not.toContain('run_command');
    const path = join(f.dir, 'shared-file.txt');
    const write = await f.invoke('call', { name: 'write_file', arguments: { path, content: 'file-only fixture' } });
    expect(write.statusCode).toBe(200); expect(write.json().isError).not.toBe(true);
    const read = await f.invoke('call', { name: 'read_file', arguments: { path } });
    expect(read.statusCode).toBe(200); expect(read.json().content[0].text).toBe('file-only fixture');
    const unsharedShell = await f.invoke('call', { name: 'run_command', arguments: { command: 'whoami' } });
    expect(unsharedShell.statusCode).toBe(422); expect(unsharedShell.json().error.reason).toBe('feature_unsupported');
    expect((await f.invoke('acquire', {})).statusCode).toBe(403);
    expect(f.nativeStart).not.toHaveBeenCalled(); expect(f.nativeSession).not.toHaveBeenCalled();
  });

  it('exposes only status when the owner has selected no assets', async () => {
    const f = await fixture([]);
    const inventory = f.server.hub.list('owner')[0].status!;
    expect(inventory).toMatchObject({ shared_assets: [], desktop_available: false, shell_available: false, files_available: false, tools: ['get_session'] });
    expect(inventory.features).toBeUndefined();
    const session = await f.invoke('call', { name: 'get_session' });
    expect(session.statusCode).toBe(200);
    expect(JSON.parse(session.json().content[0].text)).toMatchObject({ state: 'unavailable', shared_assets: [] });
    for (const name of ['run_command', 'read_file', 'screenshot']) {
      const rejected = await f.invoke('call', { name, arguments: {} });
      expect(rejected.statusCode).toBe(422); expect(rejected.json().error.reason).toBe('feature_unsupported');
    }
    expect(f.nativeStart).not.toHaveBeenCalled(); expect(f.nativeSession).not.toHaveBeenCalled();
  });

  it('works through the public orchestrator MCP endpoint and revokes a connected device', async () => {
    const f = await fixture();
    const client = new Client({ name: 'pilot-harness', version: 'test' });
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', f.origin), { requestInit: { headers: f.headers() } });
    await client.connect(transport); cleanups.push(async () => { await client.close(); });
    const inventory: any = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(JSON.parse(inventory.content[0].text).devices[0].device_id).toBe(f.id);
    const remote: any = await client.callTool({ name: 'device_call', arguments: { device_id: f.id, name: 'get_session' } });
    expect(JSON.parse(remote.content[0].text).session_id).toBe('fixture-login');
    const revoke = await f.server.app.inject({ method: 'DELETE', url: `/api/v1/devices/${f.id}`, headers: f.headers() });
    expect(revoke.statusCode).toBe(200);
    await vi.waitFor(() => expect(f.server.hub.list('owner')[0].online).toBe(false));
    expect((await f.invoke('call', { name: 'get_session' })).statusCode).toBe(403);
  });
});
