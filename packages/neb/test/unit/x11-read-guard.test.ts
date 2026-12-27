import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { Desktop, type Controllers } from '../../src/desktop.js';
import { createNebRuntime } from '../../src/device/runtime.js';
import { buildMcp } from '../../src/mcp/server.js';
import { buildServer, type AppContext } from '../../src/server.js';
import type { DesktopSessionStatus } from '../../src/session.js';

const secret = 'private-desktop-data';
const bytes = Buffer.from(secret);
const screenshotId = 'private-screenshot-handle';
const headers = { authorization: 'Bearer owner' };

async function fixture(service: 'neb' | 'computer') {
  const log = pino({ level: 'silent' });
  const initial: DesktopSessionStatus = { state: 'available', session_id: 'c1', session_generation: '100', user: { id: '1000', name: 'owner' } };
  let session = { ...initial }, change: Partial<DesktopSessionStatus> = {};
  const probe = vi.fn(async () => ({ ...session }));
  const read = vi.fn(async () => {
    // Transition after admission, while the backend is still preparing data.
    await Promise.resolve();
    session = { ...session, ...change };
  });

  // Never start an X server or native driver. The virtual case follows the
  // normal container path without supplying a physical login probe.
  const desktop = new Desktop(':99', log);
  if (service === 'neb') Object.assign(desktop, { sessionStatus: probe });
  const status = desktop.status();
  status.display.connected = true;
  vi.spyOn(desktop, 'status').mockReturnValue(status);
  const bounds = { x: 1, y: 2, width: 30, height: 40 };
  const window = { id: '0x1', epoch: 0, title: secret, app: 'test', app_instance: null, pid: 101,
    bounds, focused: true, minimized: false, maximized: false };
  const setBounds = vi.fn(async () => {});
  vi.spyOn(desktop, 'ctl').mockReturnValue({
    windows: {
      list: async () => { await read(); return [window]; },
      resolve: async () => 1,
      info: async () => { await read(); return window; },
      setBounds,
      bounds: async () => { await read(); return bounds; },
    },
    clipboard: { read: async () => { await read(); return { text: secret, generation: 1 }; } },
  } as unknown as Controllers);
  vi.spyOn(desktop, 'screenshot').mockImplementation(async () => {
    await read();
    const size = { width: 30, height: 40 };
    return {
      data: bytes, format: 'png', contentType: 'image/png',
      entry: { id: screenshotId, imageSize: size, nativeSize: size, root: size, origin: { x: 1, y: 2 }, scale: 1, geometryEpoch: 0, createdAt: 0 },
    };
  });
  const node = { element_id: 'e1', parent_id: null, depth: 0, role: 'button', native_role: 'push button',
    name: secret, value: null, description: '', bounds, states: ['enabled'], actions: ['press'] };
  const ctx: AppContext = {
    config: { ...defaults(service), display: ':99', backend: 'x11', exec: false, sharedAssets: ['desktop'], strictResponses: true },
    desktop, log, token: 'owner', version: 'test', ptyAvailable: false,
    a11y: {
      capability: async () => ({ available: true }),
      tree: async () => { await read(); return { snapshot_id: 's1', truncated: false, nodes: [node] }; },
      find: async () => { await read(); return { snapshot_id: 's1', truncated: false, matches: [node], total: 1 }; },
      act: async () => ({ ok: true }), close: async () => {},
    },
  };
  const runtime = createNebRuntime(ctx, 'unused');
  ctx.broker = runtime.broker;
  const local = vi.spyOn(runtime.broker, 'withLocalControl').mockImplementation(work => work());
  const app = await buildServer(ctx);
  const server = buildMcp(ctx, () => ({ id: 'local', kind: 'agent' }));
  const client = new Client({ name: 'test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return {
    app, probe, read, local, setBounds,
    transition(next: Partial<DesktopSessionStatus>) {
      session = { ...initial };
      change = next;
      read.mockClear();
      local.mockClear();
      probe.mockClear();
    },
    call: (path: 'direct' | 'routed', name: string, args: Record<string, unknown> = {}) => path === 'direct'
      ? client.callTool({ name, arguments: args }) : runtime.call(name, args, 'remote'),
    async close() {
      await Promise.all([app.close(), client.close(), server.close(), runtime.close?.()]);
      await desktop.stop();
    },
  };
}

it.each(['direct', 'routed'] as const)('rejects invalid accessibility limits before a %s MCP read', async path => {
  const f = await fixture('neb');
  try {
    for (const [name, args] of [
      ['get_ui_tree', { max_nodes: 0 }], ['get_ui_tree', { max_depth: -1 }], ['find_element', { max_results: -1 }],
    ] as const) {
      await expect(f.call(path, name, args)).resolves.toMatchObject({ isError: true });
    }
    expect(f.read).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

function expectNoData(value: unknown) {
  const wire = JSON.stringify(value);
  expect(wire).not.toContain(secret);
  expect(wire).not.toContain(bytes.toString('base64'));
  expect(wire).not.toContain(screenshotId);
}

describe('physical X11 read completion', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => { f = await fixture('neb'); });
  beforeEach(() => f.transition({ state: 'locked' }));
  afterAll(async () => { await f.close(); });

  it.each([
    ['GET', '/api/v1/windows'], ['GET', '/api/v1/windows/0x1'], ['GET', '/api/v1/clipboard'],
    ['GET', '/api/v1/a11y/tree'], ['POST', '/api/v1/a11y/find'],
  ] as const)('withholds %s %s when the screen locks during the read', async (method, url) => {
    const response = await f.app.inject({ method, url, headers, ...(method === 'POST' ? { payload: {} } : {}) });
    expect(f.read).toHaveBeenCalledOnce();
    expect(response.statusCode).toBe(403);
    expect(response.json().error.reason).toBe('permission_denied');
    expectNoData(response.body);
  });

  it('withholds the delayed bounds read after a window update without replaying the mutation', async () => {
    const response = await f.app.inject({ method: 'PUT', url: '/api/v1/windows/0x1/bounds', headers, payload: { x: 1 } });
    expect(f.setBounds).toHaveBeenCalledOnce();
    expect(f.read).toHaveBeenCalledOnce();
    expect(response.statusCode).toBe(403);
    expect(response.json().error.reason).toBe('permission_denied');
    expect(response.body).not.toContain('"bounds"');
  });

  it.each([{ state: 'locked' }, { session_id: 'c2' }, { session_generation: '101' }, { user: { id: '1001', name: 'other' } }] as const)(
    'withholds bytes and metadata from a handler using reply.send() after %j', async change => {
      f.transition(change);
      const response = await f.app.inject({ url: '/api/v1/screenshot', headers });
      expect(f.read).toHaveBeenCalledOnce();
      expect(response.statusCode).toBe(403);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.json().error.reason).toBe('permission_denied');
      for (const key of ['x-screenshot-id', 'x-image-size', 'x-native-size', 'x-scale', 'x-origin'])
        expect(response.headers[key]).toBeUndefined();
      expectNoData([response.body, response.headers]);
    },
  );

  describe.each(['direct', 'routed'] as const)('%s MCP', path => {
    it.each(['list_windows', 'get_ui_tree', 'find_element', 'get_clipboard', 'screenshot'])('withholds %s when the screen locks', async name => {
      const result = await f.call(path, name);
      expect(f.read).toHaveBeenCalledOnce();
      expect(f.local).toHaveBeenCalledTimes(path === 'direct' ? 1 : 0);
      expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('permission_denied') }] });
      expectNoData(result);
    });

    it('rejects results when a different login is already available', async () => {
      f.transition({ session_generation: '101' });
      const result = await f.call(path, 'get_clipboard');
      expect(f.read).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('permission_denied') }] });
      expectNoData(result);
    });
  });

  it('returns data and image headers to the same unlocked session', async () => {
    f.transition({});
    const response = await f.app.inject({ url: '/api/v1/screenshot', headers });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(bytes);
    expect(response.headers['x-screenshot-id']).toBe(screenshotId);
    for (const path of ['direct', 'routed'] as const)
      expect(JSON.stringify(await f.call(path, 'get_clipboard'))).toContain(secret);
  });
});

it('does not require a physical login for virtual X11 HTTP or MCP reads', async () => {
  vi.stubEnv('container', 'virtual-test');
  const f = await fixture('computer');
  try {
    f.transition({ state: 'locked' });
    const response = await f.app.inject({ url: '/api/v1/clipboard', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().text).toBe(secret);
    expect(JSON.stringify(await f.call('direct', 'list_windows'))).toContain(secret);
    expect(f.probe).not.toHaveBeenCalled();
  } finally {
    await f.close();
    vi.unstubAllEnvs();
  }
});
