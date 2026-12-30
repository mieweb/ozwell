import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBackend } from '../../neb/src/backend.ts';
import { defaults } from '../../neb/src/config.ts';
import { Desktop } from '../../neb/src/desktop.ts';
import { DeviceConnector } from '../../neb/src/device/connector.ts';
import { createNebRuntime } from '../../neb/src/device/runtime.ts';
import { encodeFrame } from '../../neb/src/image.ts';
import type { Asset } from '../../neb/src/neb/assets.ts';
import { buildDeviceServer } from '../src/device-server.ts';

const origin = 'https://orchestrator.example';
const cookie = '__Host-session=alice';
const other = '__Host-session=bob';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanups.splice(0).reverse()) await close();
});

function hold() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture({ assets = ['desktop'], viewOnly = false }: { assets?: Asset[]; viewOnly?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'neb-viewer-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { app, hub, store } = await buildDeviceServer({
    token: 'operator-secret', browserSessionCookie: '__Host-session', publicUrl: origin,
    databasePath: ':memory:', version: 'test', requestTimeoutMs: 2000,
  });
  cleanups.push(() => app.close());
  const local = await app.listen({ port: 0, host: '127.0.0.1' });

  // The signed-in browser uses the public origin. The synthetic desktop only
  // dials out over a loopback WebSocket, with no device HTTP listener.
  vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
    expect(String(url)).toBe(origin + '/oauth2/userinfo');
    const session = new Headers(options.headers).get('cookie');
    if (session !== cookie && session !== other) return new Response(null, { status: 401 });
    return Response.json({ user: session === cookie ? 'alice' : 'bob' });
  });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const public_key = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const id = store.enroll(store.issueEnrollment('alice').token, public_key, 'Studio').device_id;
  const stateFile = join(dir, 'identity.json');
  await writeFile(stateFile, JSON.stringify({
    origin: local, device_id: id, public_key, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }), { mode: 0o600 });

  const log = pino({ level: 'silent' });
  const desktop: DesktopBackend = new Desktop(':fixture', log);
  cleanups.push(() => desktop.stop());
  desktop.start = async () => { throw Error('Never start a real desktop in this test'); };
  let locked = false;
  desktop.sessionStatus = async () => ({
    state: locked ? 'locked' : 'available', session_id: 'fixture', session_generation: '1',
  });
  const size = { width: 64, height: 48 };
  const status = desktop.status();
  desktop.status = () => ({
    ...status, display: { ...size, name: ':fixture', connected: true },
    features: { ...status.features, screenshot: { available: true }, input: { available: true } },
  });
  const image = await encodeFrame({ ...size, data: Buffer.alloc(size.width * size.height * 4, 128) }, 'jpeg');
  const screenshot = desktop.screenshot = vi.fn(async () => ({
    data: image.data, contentType: 'image/jpeg', format: 'jpeg' as const,
    entry: desktop.registry.add({ root: size, nativeSize: size, imageSize: size, origin: { x: 0, y: 0 }, scale: 1, geometryEpoch: 1 }),
  }));
  const input = async () => ({ delivery: 'foreground' as const, pointer_moved: false, focus_changed: false, cursor: { x: 4, y: 7 } });
  const pointer = desktop.pointerAction = vi.fn(input);
  const keyboard = desktop.keyboardAction = vi.fn(input);
  const runtime = createNebRuntime({
    config: { ...defaults('neb'), sharedAssets: assets, backend: 'x11', viewOnly, fsRoot: dir },
    desktop, log, token: 'local-neb-secret', version: 'test', a11y: null, ptyAvailable: false,
  }, stateFile, 'Studio');
  const connector = new DeviceConnector({ url: local, stateFile, runtime });
  cleanups.push(() => connector.stop());
  await connector.start();
  await vi.waitFor(() => expect(hub.status('alice', id).status).toBeTruthy());

  const path = `/devices/${id}/desktop`;
  const post = (action: string, payload: Record<string, unknown>, headers: Record<string, string> = { cookie, origin }) =>
    app.inject({ method: 'POST', url: path + '/' + action, payload, headers });
  const open = async () => {
    const response = await post('open', {});
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).not.toMatch(/operator-secret|local-neb-secret|lease_id|fence/);
    expect(response.json()).toMatchObject({ viewer: expect.any(String), name: 'Studio', backend: 'x11', control: !viewOnly });
    return response.json().viewer as string;
  };
  return { app, hub, id, path, post, open, image, screenshot, pointer, keyboard, broker: runtime.broker, lock() { locked = true; } };
}

describe('browser desktop over the outbound Neb channel', () => {
  it('requires a verified owner and the configured origin, independently of management headers', async () => {
    const f = await fixture();
    const home = await f.app.inject({ url: '/', headers: { cookie } });
    expect(home.body).toContain(f.path);
    expect((await f.app.inject(f.path)).statusCode).toBe(401);
    expect((await f.app.inject({ url: f.path, headers: { cookie: other } })).statusCode).toBe(404);
    const page = await f.app.inject({ url: f.path, headers: { cookie } });
    expect(page.statusCode).toBe(200);
    expect((await f.app.inject({ url: '/api/v1/devices', headers: { cookie } })).statusCode).toBe(401);
    expect(page.headers['cache-control']).toContain('no-store');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    for (const file of ['native.js', 'keyboard.js', 'viewport.js']) {
      expect(page.body).toContain('/desktop-assets/' + file);
      const script = await f.app.inject({ url: '/desktop-assets/' + file, headers: { cookie } });
      expect(script.statusCode).toBe(200);
      expect(script.headers['content-type']).toContain('javascript');
      expect(script.headers['cache-control']).toContain('no-store');
    }
    expect(page.body).not.toMatch(/operator-secret|local-neb-secret|__Host-session=alice/);
    expect(f.broker.current()).toBeNull();
    expect((await f.post('open', {}, { origin })).statusCode).toBe(401);
    expect((await f.post('open', {}, { origin, cookie: other, 'x-ozwell-user-id': 'alice' })).statusCode).toBe(404);
    expect((await f.post('open', {}, { cookie })).statusCode).toBe(403);
    expect((await f.post('open', {}, { cookie, origin: 'https://untrusted.example' })).statusCode).toBe(403);
    expect(f.broker.current()).toBeNull();
    expect(f.screenshot).not.toHaveBeenCalled();
  });

  it('relays frames and ordered pointer and keyboard input under an exclusive lease', async () => {
    const f = await fixture();
    const viewer = await f.open();
    expect(f.broker.current()).toBeTruthy();
    expect((await f.post('open', {})).statusCode).toBe(409);
    const localControl = vi.fn(async () => {});
    await expect(f.broker.withLocalControl(localControl)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(localControl).not.toHaveBeenCalled();
    await expect(f.hub.request('alice', f.id, { action: 'acquire', caller_id: 'agent', ttl_ms: 5000 })).rejects.toMatchObject({ reason: 'permission_denied' });
    const frame = await f.post('frame', { viewer });
    expect(frame.statusCode).toBe(200);
    expect(frame.headers['content-type']).toContain('image/jpeg');
    expect(frame.headers['cache-control']).toContain('no-store');
    expect(frame.rawPayload).toEqual(f.image.data);
    const screenshot_id = frame.headers['x-screenshot-id'];
    expect(screenshot_id).toBeTruthy();
    const event = { action: 'click', button: 'left', space: 'screenshot', screenshot_id, x: 4, y: 7 };
    const click = { viewer, kind: 'pointer', sequence: 1, event };
    expect((await f.post('input', { ...click, event: { ...event, x: 64 } })).statusCode).toBe(409);
    expect((await f.post('input', { ...click, event: { ...event, screenshot_id: 'stale' } })).statusCode).toBe(409);
    expect(f.pointer).not.toHaveBeenCalled();
    expect((await f.post('input', click)).statusCode).toBe(200);
    expect(f.pointer).toHaveBeenCalledWith(expect.objectContaining(event), expect.anything());
    expect((await f.post('input', click)).statusCode).toBe(409);
    expect(f.pointer).toHaveBeenCalledTimes(1);
    const type = { action: 'type', text: 'Sample' };
    expect((await f.post('input', { viewer, kind: 'keyboard', sequence: 2, event: type })).statusCode).toBe(200);
    expect(f.keyboard).toHaveBeenCalledWith(expect.objectContaining(type), expect.anything());
    const paste = { action: 'hotkey', keys: ['super', 'v'] };
    expect((await f.post('input', { viewer, kind: 'keyboard', sequence: 3, event: paste })).statusCode).toBe(200);
    expect(f.keyboard).toHaveBeenCalledWith(expect.objectContaining(paste), expect.anything());
    expect((await f.post('release', { viewer })).statusCode).toBe(200);
    expect(f.broker.current()).toBeNull();
    expect((await f.post('frame', { viewer })).statusCode).toBe(403);
    expect(f.screenshot).toHaveBeenCalledTimes(1);
  });

  it.each(['frame', 'input'] as const)('waits for an in-flight %s and lease teardown before acknowledging Pause', async action => {
    const f = await fixture();
    const viewer = await f.open();
    const lease = f.broker.current()!;
    const work = hold();
    const receipt = hold();
    if (action === 'frame') {
      const capture = f.screenshot.getMockImplementation()!;
      f.screenshot.mockImplementationOnce(async () => { await work.promise; return capture(); });
    } else {
      expect((await f.post('frame', { viewer })).statusCode).toBe(200);
      const type = f.keyboard.getMockImplementation()!;
      f.keyboard.mockImplementationOnce(async () => { await work.promise; return type(); });
    }
    const request = f.hub.request.bind(f.hub);
    const release = vi.fn(async (...args: Parameters<typeof request>) => {
      const response = await request(...args);
      await receipt.promise;
      return response;
    });
    vi.spyOn(f.hub, 'request').mockImplementation((...args) =>
      args[2].action === 'release' ? release(...args) : request(...args));
    const payload = action === 'frame' ? { viewer } :
      { viewer, kind: 'keyboard', sequence: 1, event: { action: 'type', text: 'Sample' } };
    const pending = f.post(action, payload).then(reply => reply.statusCode);
    const operation = action === 'frame' ? f.screenshot : f.keyboard;
    const acknowledged = vi.fn();
    const pause = () => f.post('release', { viewer }).then(reply => { acknowledged(); return reply.statusCode; });
    try {
      await vi.waitFor(() => expect(operation).toHaveBeenCalledTimes(1));
      expect((await f.post('frame', { viewer })).statusCode).toBe(409);
      const first = pause();
      // A new frame is denied as soon as teardown starts, before releasing Neb.
      await vi.waitFor(async () => expect((await f.post('frame', { viewer })).statusCode).toBe(403));
      expect(release).not.toHaveBeenCalled();
      expect(acknowledged).not.toHaveBeenCalled();
      expect(f.broker.current()?.id).toBe(lease.id);
      work.resolve();
      await vi.waitFor(() => expect(f.broker.current()).toBeNull());
      const second = pause();
      expect((await f.post('open', {})).statusCode).toBe(409);
      expect(acknowledged).not.toHaveBeenCalled();
      receipt.resolve();
      expect(await first).toBe(200);
      const resumed = await f.open();
      expect(resumed).not.toBe(viewer);
      expect(f.broker.current()!.fence).toBeGreaterThan(lease.fence);
      expect(await second).toBe(200);
      expect(release).toHaveBeenCalledTimes(1);
      expect(await pending).toBe(409);
      expect(operation).toHaveBeenCalledTimes(1);
      expect((await f.post('frame', { viewer: resumed })).statusCode).toBe(200);
    } finally {
      work.resolve();
      receipt.resolve();
    }
  });

  it('waits for a pending renewal on Pause without dispatching the next frame', async () => {
    const f = await fixture();
    const viewer = await f.open();
    const now = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 11_000);
    const receipt = hold();
    const request = f.hub.request.bind(f.hub);
    const renew = vi.fn(async (...args: Parameters<typeof request>) => {
      const response = await request(...args);
      await receipt.promise;
      return response;
    });
    vi.spyOn(f.hub, 'request').mockImplementation((...args) =>
      args[2].action === 'renew' ? renew(...args) : request(...args));
    try {
      const frame = f.post('frame', { viewer }).then(reply => reply.statusCode);
      await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce());
      const pause = f.post('release', { viewer }).then(reply => reply.statusCode);
      await vi.waitFor(async () => expect((await f.post('frame', { viewer })).statusCode).toBe(403));
      expect(f.broker.current()).toBeTruthy();
      receipt.resolve();
      expect(await pause).toBe(200);
      expect(f.broker.current()).toBeNull();
      expect(await frame).toBe(409);
      expect(f.screenshot).not.toHaveBeenCalled();
    } finally {
      receipt.resolve();
      clock.mockRestore();
    }
  });

  it('does not acknowledge release when Neb fails to confirm teardown', async () => {
    const f = await fixture();
    const viewer = await f.open();
    vi.spyOn(f.hub, 'request').mockRejectedValueOnce(new Error('disconnected'));
    const response = await f.post('release', { viewer });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.reason).toBe('completion_unknown');
    expect((await f.post('frame', { viewer })).statusCode).toBe(403);
  });

  it('renews the same lease while the tab is active and fences it after inactivity', async () => {
    const f = await fixture();
    const viewer = await f.open();
    const lease = f.broker.current()!;
    const now = Date.now;
    const clock = vi.spyOn(Date, 'now');
    try {
      // Advance only the wall clock, leaving the WebSocket and request timers real.
      clock.mockImplementation(() => now() + 11_000);
      expect((await f.post('frame', { viewer })).statusCode).toBe(200);
      const renewed = f.broker.current()!;
      expect(renewed.id).toBe(lease.id);
      expect(renewed.fence).toBe(lease.fence);
      expect(renewed.expires_at).toBeGreaterThan(lease.expires_at);
      clock.mockImplementation(() => now() + 32_000);
      expect((await f.post('frame', { viewer })).statusCode).toBe(403);
      expect(f.broker.current()).toBeNull();
      expect(f.screenshot).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });

  it('rejects forged, cross-origin and out-of-order operations without dispatching them', async () => {
    const f = await fixture({ assets: ['desktop', 'shell', 'files'] });
    const viewer = await f.open();
    expect((await f.post('frame', { viewer: randomUUID() })).statusCode).toBe(403);
    expect((await f.post('frame', { viewer }, { origin, cookie: other })).statusCode).toBe(404);
    expect((await f.post('frame', { viewer }, { origin, cookie: '__Host-session=expired' })).statusCode).toBe(401);
    expect((await f.post('release', { viewer }, { cookie, origin: 'https://other.example' })).statusCode).toBe(403);
    expect(f.broker.current()).toBeTruthy();
    const key = { viewer, sequence: 1, kind: 'keyboard', event: { action: 'type', text: 'Sample' } };
    for (const body of [
      { ...key, name: 'run_command' }, { ...key, kind: 'read_file' }, { ...key, event: { action: 'run_command' } },
      { ...key, event: { action: 'press', key: 'AudioVolumeUp' } },
      { ...key, event: { action: 'hotkey', keys: ['x', 'y'] } },
      { ...key, event: { action: 'hotkey', keys: ['ctrl', 'AltGraph'] } },
      { ...key, lease_id: 'fake', fence: 1 }, { ...key, kind: 'pointer', event: { action: 'click', x: 1, y: 2 } },
    ]) expect((await f.post('input', body)).statusCode).toBe(400);
    expect((await f.post('input', { ...key, sequence: 2 })).statusCode).toBe(409);
    expect(f.keyboard).not.toHaveBeenCalled();
    expect(f.pointer).not.toHaveBeenCalled();
    expect(f.screenshot).not.toHaveBeenCalled();
  });

  it('enforces view-only mode and rechecks the OS lock for each frame', async () => {
    const f = await fixture({ viewOnly: true });
    const viewer = await f.open();
    expect((await f.post('frame', { viewer })).statusCode).toBe(200);
    const event = { action: 'type', text: 'blocked' };
    expect((await f.post('input', { viewer, kind: 'keyboard', sequence: 1, event })).statusCode).toBe(403);
    expect(f.keyboard).not.toHaveBeenCalled();
    f.lock();
    expect((await f.post('frame', { viewer })).statusCode).toBe(403);
    expect(f.screenshot).toHaveBeenCalledTimes(1);
    await f.post('release', { viewer });
    expect(f.broker.current()).toBeNull();
  });

  it('denies unshared desktops and does not advertise a viewer for shell-only devices', async () => {
    const f = await fixture({ assets: ['shell'] });
    expect((await f.app.inject({ url: '/', headers: { cookie } })).body).not.toContain(f.path);
    expect((await f.post('open', {})).statusCode).toBe(403);
    expect(f.broker.current()).toBeNull();
    expect(f.screenshot).not.toHaveBeenCalled();
  });

  it('fails closed when a paired device is revoked during a session', async () => {
    const f = await fixture();
    const viewer = await f.open();
    f.hub.revoke('alice', f.id);
    expect((await f.post('frame', { viewer })).statusCode).toBe(503);
    expect(f.screenshot).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.broker.current()).toBeNull());
  });
});
