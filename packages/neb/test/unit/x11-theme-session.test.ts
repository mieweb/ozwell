import { EventEmitter } from 'node:events';
import pino from 'pino';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { Desktop } from '../../src/desktop.js';
import { trackDesktopDispatch } from '../../src/device/dispatch.js';
import { buildServer } from '../../src/server.js';
import { setTheme } from '../../src/theme.js';

// Exercise the HTTP admission hook and the real theme queue, without inspecting
// host processes, running XFCE commands, or reading or writing the user's marker.
const native = vi.hoisted(() => ({
  lookup: vi.fn<() => Promise<string[]>>(), spawn: vi.fn<() => EventEmitter>(),
  run: vi.fn(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('spawn'));
    return Object.assign(Promise.resolve({}), { child });
  }), write: vi.fn(async () => {}),
}));
vi.mock('node:child_process', async original => {
  const { promisify } = await import('node:util');
  return { ...await original<typeof import('node:child_process')>(), spawn: native.spawn,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: native.run }) };
});
vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: async (path: string) => path.endsWith('/comm') ? 'xfsettingsd' : path.endsWith('/environ') ? 'DISPLAY=:99' : 'light\n',
  stat: async () => ({ uid: process.getuid?.() }), readdir: native.lookup, mkdir: async () => {}, writeFile: native.write,
}));

let locked: boolean;
function daemon(onExit?: () => void) {
  const child = new EventEmitter();
  queueMicrotask(() => { child.emit('spawn'); onExit?.(); child.emit('exit', 0); });
  return child;
}
beforeEach(() => {
  locked = false;
  vi.clearAllMocks();
  native.lookup.mockResolvedValue([]);
  native.spawn.mockImplementation(() => daemon());
});

async function fixture(service: 'neb' | 'computer' = 'neb') {
  const log = pino({ level: 'silent' });
  const desktop = new Desktop(':99', log);
  const probe = vi.fn(async () => ({ state: locked ? 'locked' : 'available', session_id: 'test', session_generation: '1' }));
  Object.assign(desktop, { sessionStatus: probe });
  const publish = vi.spyOn(desktop.bus, 'publish');
  const app = await buildServer({
    config: { ...defaults(service), display: ':99', backend: 'x11', sharedAssets: ['desktop'], strictResponses: true },
    desktop, log, token: 'owner', version: 'test', ptyAvailable: false, a11y: null,
  });
  onTestFinished(async () => { await app.close(); await desktop.stop(); });
  const put = () => app.inject({ method: 'PUT', url: '/api/v1/desktop/theme',
    headers: { authorization: 'Bearer owner' }, payload: { scheme: 'dark' } });
  return { put, probe, publish };
}

describe('X11 theme dispatch', () => {
  it('distinguishes a missing daemon from a failed update after xfconf-query started', async () => {
    const state = { dispatched: false };
    native.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' })));
      return child;
    });
    await expect(trackDesktopDispatch(state, () => setTheme('dark', ':99'))).rejects.toThrow('xfsettingsd is not installed');
    expect(state.dispatched).toBe(false);
    native.lookup.mockResolvedValueOnce(['1']); // An existing daemon leaves only the setting updates.
    native.write.mockRejectedValueOnce(new Error('marker write failed'));
    await expect(trackDesktopDispatch(state, () => setTheme('dark', ':99'))).rejects.toThrow('marker write failed');
    expect(native.spawn).toHaveBeenCalledOnce();
    expect(state.dispatched).toBe(true);
  });

  it.each(['discovery', 'startup'])('blocks further native changes if the login locks during daemon %s', async phase => {
    const { put, publish } = await fixture();
    if (phase === 'discovery') native.lookup.mockImplementationOnce(async () => { locked = true; return []; });
    else native.spawn.mockImplementationOnce(() => daemon(() => { locked = true; }));
    const response = await put();
    expect(response.statusCode).toBe(403);
    expect(response.json().error.reason).toBe('permission_denied');
    expect(native.spawn).toHaveBeenCalledTimes(phase === 'discovery' ? 0 : 1);
    expect(native.run).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalledWith('desktop.theme', expect.anything());
  });

  it('does not dispatch a request that waited in the queue while the desktop locked', async () => {
    const { put, probe } = await fixture();
    let unblock!: (pids: string[]) => void;
    const pending = new Promise<string[]>(resolve => { unblock = resolve; });
    native.lookup.mockReturnValueOnce(pending);
    const earlier = setTheme('light', ':98');
    const queued = Promise.resolve(put());
    try {
      await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      locked = true;
    } finally { unblock([]); }
    await earlier;
    expect((await queued).statusCode).toBe(403);
    // Only the earlier, virtual operation ran.
    expect(native.spawn).toHaveBeenCalledOnce();
    expect(native.run).toHaveBeenCalledTimes(3);
    expect(native.write).toHaveBeenCalledOnce();
  });

  it('keeps virtual X11 free of additional physical login checks', async () => {
    const { put, probe } = await fixture('computer');
    native.lookup.mockImplementationOnce(async () => { locked = true; return []; });
    const response = await put();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ scheme: 'dark', set: true });
    expect(probe).toHaveBeenCalledOnce();
    expect(native.run).toHaveBeenCalledTimes(3);
    expect(native.write).toHaveBeenCalledOnce();
  });
});
