import { EventEmitter } from 'node:events';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Desktop } from '../../src/desktop.js';
import { ApiError } from '../../src/errors.js';
import type { XSession } from '../../src/x11/connection.js';
import { XK } from '../../src/x11/keymap.js';
import * as image from '../../src/image.js';
import { ocr } from '../../src/ocr.js';

vi.mock('../../src/ocr.js', () => ({ ocr: vi.fn() }));

const desktops: Desktop[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(desktops.splice(0).map(desktop => desktop.stop()));
  vi.restoreAllMocks();
});

// Exercise the real queue, keyboard mapping and XTEST dispatch without an X server.
function fixture(physical = true) {
  let locked = false;
  const check = vi.fn(async () => {
    if (locked) throw new ApiError('permission_denied', 'Desktop locked');
  });
  const desktop = new Desktop(':fake', pino({ enabled: false }), physical ? check : undefined);
  desktops.push(desktop);
  const events: string[] = [];
  const names = ['key-down', 'key-up', 'button-down', 'button-up', 'move'];
  const fakeInput = vi.fn((type: number, detail: number) => {
    events.push(`${names[type - 2]}:${detail}`);
  });
  const pointer = vi.fn((_root, reply) => reply(null, { rootX: 0, rootY: 0 }));
  const getImage = vi.fn((_format, _root, _x, _y, width, height, _mask, reply) => reply(null, { data: Buffer.alloc(width * height * 4) }));
  const session = Object.assign(new EventEmitter(), {
    root: 1, width: 100, height: 100, allocId: () => 2, atom: async () => 1,
    geometryEpoch: 1, pixel: { bitsPerPixel: 32, bigEndian: false, redShift: 16, greenShift: 8, blueShift: 0, redMax: 255 },
    display: { min_keycode: 8, max_keycode: 11 },
    ext: { xtest: { FakeInput: fakeInput } },
    X: {
      CreateWindow() {},
      GetImage: getImage,
      QueryPointer: pointer,
      GetProperty: (...args: any[]) => args.at(-1)(null, { type: 1, data: Buffer.alloc(0) }),
      GetKeyboardMapping: (_min: number, _count: number, reply: (error: null, rows: number[][]) => void) =>
        reply(null, [[97, 65], [XK.Control_L], [XK.Shift_L], [118, 86]]),
    },
    sync: async () => {},
  }) as unknown as XSession;
  vi.spyOn(desktop.x, 'require').mockReturnValue(session);
  return { desktop, check, events, pointer, getImage, lock: () => { locked = true; }, unlock: () => { locked = false; } };
}

describe('X11 screenshot admission', () => {
  it('invalidates full-screen screenshot IDs when a same-size X display replaces the connection', async () => {
    const { desktop } = fixture();
    const { entry } = await desktop.screenshot();
    const replacement = fixture();
    const next = replacement.desktop.x.require();
    expect(next.geometryEpoch).toBe(entry.geometryEpoch);
    expect(entry.root).toEqual({ width: next.width, height: next.height });
    desktop.x.emit('down');
    vi.mocked(desktop.x.require).mockReturnValue(next);
    desktop.x.emit('session', next);
    const click = (screenshot_id: string) => desktop.pointerAction({ action: 'click', x: 1, y: 1, screenshot_id });
    await expect(click(entry.id)).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(replacement.events).toEqual([]);
    await click((await desktop.screenshot()).entry.id);
    expect(replacement.events).toContain('button-down:1');
  });

  it('blocks a locked physical desktop before capture', async () => {
    const { desktop, getImage, lock } = fixture();
    lock();
    await expect(desktop.screenshot()).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(getImage).not.toHaveBeenCalled();
  });

  it.each(['encoding', 'OCR'])('discards output and the screenshot handle if a lock occurs during %s', async step => {
    const { desktop, lock, getImage } = fixture();
    const add = vi.spyOn(desktop.registry, 'add');
    if (step === 'OCR') {
      vi.mocked(ocr).mockImplementationOnce(async () => { lock(); return 'private'; });
    } else {
      vi.spyOn(image, 'encodeFrame').mockImplementationOnce(async () => {
        lock();
        return { data: Buffer.from('private'), width: 100, height: 100, format: 'png' };
      });
    }
    await expect(desktop.screenshot({ ocr: step === 'OCR' })).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(getImage).toHaveBeenCalledOnce();
    expect(add).not.toHaveBeenCalled();
  });

  it('does not publish the old frame when the X display changes during OCR', async () => {
    const { desktop } = fixture();
    const add = vi.spyOn(desktop.registry, 'add');
    vi.mocked(ocr).mockImplementationOnce(async () => { desktop.ctl().s.geometryEpoch++; return 'private'; });
    await expect(desktop.screenshot({ ocr: true })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(add).not.toHaveBeenCalled();
  });

  it('retains virtual-desktop screenshots without a host session guard', async () => {
    const { desktop, check, lock } = fixture(false);
    lock();
    vi.mocked(ocr).mockResolvedValueOnce('virtual desktop');
    const result = await desktop.screenshot({ ocr: true });
    expect(result.text).toBe('virtual desktop');
    expect(desktop.registry.get(result.entry.id)).toBe(result.entry);
    expect(check).not.toHaveBeenCalled();
  });
});

describe('physical X11 input admission', () => {
  it('checks for window ID reuse after a screenshot click leaves the queue', async () => {
    const { desktop, events } = fixture();
    const { input, windows, s } = desktop.ctl();
    const bounds = { x: 0, y: 0, width: 10, height: 10 };
    const size = { width: 10, height: 10 };
    const shot = desktop.registry.add({
      window: { wid: 42, id: '0x2a', epoch: 1, pid: null, bounds }, origin: { x: 0, y: 0 }, scale: 1,
      root: { width: s.width, height: s.height }, geometryEpoch: s.geometryEpoch, imageSize: size, nativeSize: size,
    });
    let epoch = 1;
    vi.spyOn(windows, 'screenshotInfo').mockImplementation(async () => ({ id: '0x2a', epoch, pid: null, bounds }));
    const earlier = input.run(async () => { epoch++; });
    const click = desktop.pointerAction({ action: 'click', x: 1, y: 1, screenshot_id: shot.id });
    await earlier;
    await expect(click).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(events).toEqual([]);
  });

  it('checks queued keyboard and pointer work again when each operation starts', async () => {
    const { desktop, check, events, pointer, lock, unlock } = fixture();
    let unblock!: () => void;
    let notify!: () => void;
    const started = new Promise<void>(resolve => { notify = resolve; });
    const first = desktop.ctl().input.run(() => new Promise<void>(resolve => { unblock = resolve; notify(); }));
    await started;
    const key = desktop.keyboardAction({ action: 'type', text: 'a' });
    const mouse = desktop.pointerAction({ action: 'click', x: 4, y: 8 });
    lock();
    unblock();
    await first;
    for (const result of await Promise.allSettled([key, mouse])) {
      expect(result).toMatchObject({ status: 'rejected', reason: { reason: 'permission_denied' } });
    }
    expect(check).toHaveBeenCalledTimes(3);
    expect(pointer).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    unlock();
    await desktop.keyboardAction({ action: 'type', text: 'a' });
    expect(events).toEqual(['key-down:8', 'key-up:8']);
  });

  it.each(['type', 'press', 'hotkey'] as const)('interrupts delayed %s before sending another keystroke', async action => {
    vi.useFakeTimers();
    const { desktop, events, lock } = fixture();
    const result = desktop.keyboardAction({ action, text: 'aa', key: 'a', repeat: 2, delay_ms: 50 });
    const denied = expect(result).rejects.toMatchObject({ reason: 'permission_denied' });
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['key-down:8', 'key-up:8']);
    lock();
    await vi.advanceTimersByTimeAsync(50);
    await denied;
    expect(events).toEqual(['key-down:8', 'key-up:8']);
  });

  it('releases a partially pressed chord if the session locks before the next key', async () => {
    const { desktop, events, lock } = fixture();
    vi.spyOn(desktop.ctl().s, 'sync').mockImplementationOnce(async () => { lock(); });
    await expect(desktop.keyboardAction({ action: 'press', key: 'a', modifiers: ['ctrl', 'shift'] }))
      .rejects.toMatchObject({ reason: 'permission_denied' });
    expect(events).toEqual(['key-down:9', 'key-up:9']);
  });

  it('stops a drag after lock and releases its button and modifier', async () => {
    vi.useFakeTimers();
    const { desktop, events, lock } = fixture();
    const result = desktop.pointerAction({ action: 'drag', x: 0, y: 0, to: { x: 40, y: 20 }, duration_ms: 64, modifiers: ['ctrl'] });
    const denied = expect(result).rejects.toMatchObject({ reason: 'permission_denied' });
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['move:0', 'key-down:9', 'button-down:1', 'move:0']);
    lock();
    await vi.advanceTimersByTimeAsync(16);
    await denied;
    expect(events.slice(4)).toEqual(['button-up:1', 'key-up:9']);
  });

  it('checks each click in a double-click', async () => {
    vi.useFakeTimers();
    const { desktop, events, lock } = fixture();
    const result = desktop.pointerAction({ action: 'click', count: 2 });
    const denied = expect(result).rejects.toMatchObject({ reason: 'permission_denied' });
    await vi.advanceTimersByTimeAsync(1);
    lock();
    await vi.advanceTimersByTimeAsync(40);
    await denied;
    expect(events).toEqual(['button-down:1', 'button-up:1']);
  });

  it('restores the previous clipboard without pasting if the session locks during the paste delay', async () => {
    vi.useFakeTimers();
    const { desktop, events, lock } = fixture();
    const { clipboard } = desktop.ctl();
    vi.spyOn(clipboard, 'read').mockResolvedValue({ text: 'original', generation: 1 });
    const write = vi.spyOn(clipboard, 'write').mockResolvedValue(2);
    const result = desktop.keyboardAction({ action: 'type', mode: 'paste', text: 'new' });
    const denied = expect(result).rejects.toMatchObject({ reason: 'permission_denied' });
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledWith({ text: 'new' });
    lock();
    await vi.advanceTimersByTimeAsync(30);
    await denied;
    expect(write).toHaveBeenLastCalledWith({ text: 'original' });
    expect(events).toEqual([]);
  });

  it('keeps virtual X11 input independent of the host login session', async () => {
    const { desktop, check, events, lock } = fixture(false);
    lock();
    await desktop.pointerAction({ action: 'click' });
    expect(check).not.toHaveBeenCalled();
    expect(events).toEqual(['button-down:1', 'button-up:1']);
  });
});
