import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { resolvePoint, screenshotWindow, ScreenshotRegistry } from '../../src/coords.js';
import type { XSession } from '../../src/x11/connection.js';
import { WindowManager } from '../../src/x11/windows.js';

const root = { width: 200, height: 100 };
const bounds = { x: 10, y: 5, width: 40, height: 20 };

function fixture(window = screenshotWindow(42, { id: '0x2a', epoch: 3, pid: 100, bounds })) {
  const registry = new ScreenshotRegistry();
  const entry = registry.add({
    window, origin: { x: 10, y: 5 }, scale: 1, root, geometryEpoch: 1,
    imageSize: { width: 40, height: 20 }, nativeSize: { width: 40, height: 20 },
  });
  return { window, point: { screenshot_id: entry.id, x: 1, y: 1 }, ctx: { registry, root, geometryEpoch: 1 } };
}

describe('window screenshot coordinates', () => {
  it('rounds pixels by default and preserves fractional logical points', async () => {
    const { ctx } = fixture();
    const point = { x: 1.5, y: 1.25, space: 'window' as const, window: 42 };
    const windowBounds = async () => bounds;
    await expect(resolvePoint(point, { ...ctx, windowBounds })).resolves.toEqual({ x: 12, y: 6 });
    await expect(resolvePoint(point, { ...ctx, windowBounds, coordinateUnit: 'point' })).resolves.toEqual({ x: 11.5, y: 6.25 });
  });

  it('requires the observed identity and bounds, even when the handle is still valid', async () => {
    const { window, point, ctx } = fixture();
    const windowInfo = vi.fn(async () => ({ ...window }));
    await expect(resolvePoint(point, { ...ctx, windowInfo })).resolves.toEqual({ x: 11, y: 6 });
    expect(windowInfo).toHaveBeenCalledWith(42);
    for (const change of [{ id: '0x2b' }, { epoch: 4 }, { pid: 101 }, { bounds: { ...bounds, x: 11 } }]) {
      windowInfo.mockResolvedValueOnce({ ...window, ...change });
      await expect(resolvePoint(point, { ...ctx, windowInfo })).rejects.toMatchObject({ reason: 'stale_geometry' });
    }
    await expect(resolvePoint(point, { ...ctx, windowBounds: async () => bounds })).rejects.toMatchObject({ reason: 'stale_geometry' });
  });

  it('tracks destruction of an X11 window captured directly before it appears in list_windows', async () => {
    const session = Object.assign(new EventEmitter(), {
      root: 1, atom: async () => 1,
      X: {
        ChangeWindowAttributes: vi.fn(),
        GetProperty: (...args: any[]) => args.at(-1)(null, { type: 1, data: Buffer.alloc(0) }),
      },
    }) as unknown as XSession;
    const windows = new WindowManager(session);
    vi.spyOn(windows, 'bounds').mockResolvedValue(bounds);
    const { point, ctx } = fixture(screenshotWindow(42, await windows.screenshotInfo(42)));
    const windowInfo = (wid: number) => windows.screenshotInfo(wid);
    await expect(resolvePoint(point, { ...ctx, windowInfo })).resolves.toEqual({ x: 11, y: 6 });
    session.emit('xevent', { name: 'DestroyNotify', wid: 42 });
    await expect(resolvePoint(point, { ...ctx, windowInfo })).rejects.toMatchObject({ reason: 'stale_geometry' });
  });
});
