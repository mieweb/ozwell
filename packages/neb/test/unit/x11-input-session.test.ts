import { EventEmitter } from 'node:events';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Desktop } from '../../src/desktop.js';
import { trackDesktopDispatch } from '../../src/device/dispatch.js';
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

describe('physical X11 window mutations', () => {
  it.each([
    ['activate', '_NET_ACTIVE_WINDOW'], ['minimize', 'WM_CHANGE_STATE'],
    ['maximize', '_NET_WM_STATE'], ['close', '_NET_CLOSE_WINDOW'],
  ] as const)('blocks %s when the desktop locks during the last atom lookup', async (action, message) => {
    const { desktop, lock } = fixture();
    const { windows, s } = desktop.ctl();
    const send = s.X.SendClientMessage = vi.fn();
    vi.spyOn(windows, 'hasWindowManager').mockResolvedValue(true);
    vi.spyOn(s, 'atom').mockImplementation(async name => { if (name === message) lock(); return 1; });
    await expect(windows[action](42)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(send).not.toHaveBeenCalled();
  });

  it('checks again between unmaximizing and resizing', async () => {
    const { desktop, lock } = fixture();
    const { windows, s } = desktop.ctl();
    const send = s.X.SendClientMessage = vi.fn();
    vi.spyOn(windows, 'hasWindowManager').mockResolvedValue(true);
    vi.spyOn(s, 'sync').mockImplementationOnce(async () => lock());
    const state = { dispatched: false };
    await expect(trackDesktopDispatch(state, () => windows.setBounds(42, { width: 80 }))).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(state.dispatched).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(['activate', 'setBounds', 'close'] as const)('guards the %s fallback without a window manager', async action => {
    const { desktop, lock } = fixture();
    const { windows, s } = desktop.ctl();
    const mutate = vi.fn();
    Object.assign(s.X, { MapWindow: mutate, RaiseWindow: mutate, SetInputFocus: mutate, ConfigureWindow: mutate, DestroyWindow: mutate });
    vi.spyOn(windows, 'hasWindowManager').mockImplementation(async () => { lock(); return false; });
    const op = action === 'setBounds' ? windows.setBounds(42, { x: 5 }) : windows[action](42);
    await expect(op).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(mutate).not.toHaveBeenCalled();
  });

  it('stops before changing focus if the desktop locks while raising a window', async () => {
    const { desktop, lock } = fixture();
    const { windows, s } = desktop.ctl();
    const focus = vi.fn();
    Object.assign(s.X, { MapWindow: vi.fn(), RaiseWindow: lock, SetInputFocus: focus });
    vi.spyOn(windows, 'hasWindowManager').mockResolvedValue(false);
    await expect(windows.activate(42)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(focus).not.toHaveBeenCalled();
  });

  it('guards the ICCCM close message after resolving WM_PROTOCOLS', async () => {
    const { desktop, lock } = fixture();
    const { windows, s } = desktop.ctl();
    const send = s.X.SendClientMessage = vi.fn();
    vi.spyOn(windows, 'hasWindowManager').mockResolvedValue(false);
    s.X.GetProperty = (...args: any[]) => args.at(-1)(null, { type: 1, data: Buffer.from([1, 0, 0, 0]) });
    vi.spyOn(s, 'atom').mockImplementation(async name => { if (name === 'WM_DELETE_WINDOW') lock(); return 1; });
    await expect(windows.close(42)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps virtual window actions independent of the host session', async () => {
    const { desktop, lock, check } = fixture(false);
    const { windows, s } = desktop.ctl();
    const send = s.X.SendClientMessage = vi.fn();
    vi.spyOn(windows, 'hasWindowManager').mockResolvedValue(true);
    lock();
    await windows.setBounds(42, { width: 80 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(check).not.toHaveBeenCalled();
  });
});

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

describe('X11 clipboard admission', () => {
  it.each([
    ['PRIMARY', { text: 'new' }],
    ['CLIPBOARD', { image_png_base64: 'AA==' }],
  ] as const)('keeps the prior content when the session locks during the %s lookup', async (selection, content) => {
    const { desktop, lock } = fixture();
    const { clipboard, s } = desktop.ctl();
    const claim = s.X.SetSelectionOwner = vi.fn();
    await clipboard.write({ text: 'original' });
    claim.mockClear();
    const change = vi.fn();
    clipboard.on('changed', change);
    vi.spyOn(s, 'atom').mockImplementation(async name => {
      if (name === selection) {
        expect(await clipboard.read()).toEqual({ text: 'original', generation: 1 });
        lock();
      }
      return 1;
    });
    const state = { dispatched: false };
    await expect(trackDesktopDispatch(state, () => clipboard.write(content))).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(state.dispatched).toBe(false);
    expect(claim).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
    expect(await clipboard.read()).toEqual({ text: 'original', generation: 1 });
  });

  it('does not restore stale data over a newer clipboard write during paste', async () => {
    const { desktop, lock } = fixture();
    const { clipboard, s } = desktop.ctl();
    const claim = s.X.SetSelectionOwner = vi.fn();
    await clipboard.write({ text: 'original' });
    await clipboard.withTemporaryText('temporary', async () => {
      await clipboard.write({ text: 'newer' });
      lock();
    });
    expect(claim).toHaveBeenCalledTimes(6);
    expect(await clipboard.read()).toEqual({ text: 'newer', generation: 3 });
  });

  it('does not reclaim the selection when another application copies during paste', async () => {
    const { desktop } = fixture();
    const { clipboard, s } = desktop.ctl();
    const claim = s.X.SetSelectionOwner = vi.fn();
    s.X.GetSelectionOwner = (_atom: number, reply: (error: null, owner: number) => void) => reply(null, 0);
    await clipboard.write({ text: 'original' });
    await clipboard.withTemporaryText('temporary', async () => {
      s.emit('xevent', { name: 'SelectionClear', selection: 1 });
    });
    expect(claim).toHaveBeenCalledTimes(4);
    expect(await clipboard.read()).toEqual({ generation: 2 });
  });

  it('retains virtual clipboard and primary selection writes without a host login probe', async () => {
    const { desktop, lock, check } = fixture(false);
    const { clipboard, s } = desktop.ctl();
    const claim = s.X.SetSelectionOwner = vi.fn();
    vi.spyOn(s, 'atom').mockImplementation(async name => name === 'CLIPBOARD' ? 10 : 11);
    lock();
    await clipboard.write({ text: 'virtual' });
    expect(claim.mock.calls).toEqual([[2, 10, 0], [2, 11, 0]]);
    expect(await clipboard.read()).toEqual({ text: 'virtual', generation: 1 });
    expect(check).not.toHaveBeenCalled();
  });
});

describe('physical X11 input admission', () => {
  it.each(['key', 'button', 'move', 'clipboard', 'window'])('records %s dispatch even if X11 sync fails', async action => {
    const { desktop } = fixture();
    const { input, clipboard, windows, s } = desktop.ctl();
    s.X.SetSelectionOwner = s.X.ConfigureWindow = vi.fn();
    vi.spyOn(windows, 'hasWindowManager').mockResolvedValue(false);
    vi.spyOn(s, 'sync').mockRejectedValueOnce(new Error('lost acknowledgement'));
    const state = { dispatched: false };
    await expect(trackDesktopDispatch(state, async () => {
      if (action === 'key') await input.tap(97);
      if (action === 'button') await input.button(1, true);
      if (action === 'move') await input.moveTo(1, 2);
      if (action === 'clipboard') await clipboard.write({ text: 'test' });
      if (action === 'window') await windows.setBounds(42, { x: 3 });
    })).rejects.toThrow('lost acknowledgement');
    expect(state.dispatched).toBe(true);
  });

  it('does not count releasing previously held input as dispatch of a rejected operation', async () => {
    const { desktop, lock, events } = fixture();
    await desktop.ctl().input.keyRaw(97, true);
    lock();
    const state = { dispatched: false };
    await expect(trackDesktopDispatch(state, () => desktop.pointerAction({ action: 'click' })))
      .rejects.toMatchObject({ reason: 'permission_denied' });
    expect(events).toEqual(['key-down:8', 'key-up:8']);
    expect(state.dispatched).toBe(false);
  });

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
    const { clipboard, s } = desktop.ctl();
    const claim = s.X.SetSelectionOwner = vi.fn();
    await clipboard.write({ text: 'original' });
    claim.mockClear();
    const result = desktop.keyboardAction({ action: 'type', mode: 'paste', text: 'new' });
    const denied = expect(result).rejects.toMatchObject({ reason: 'permission_denied' });
    await vi.advanceTimersByTimeAsync(1);
    expect(await clipboard.read()).toEqual({ text: 'new', generation: 2 });
    lock();
    await vi.advanceTimersByTimeAsync(30);
    await denied;
    expect(await clipboard.read()).toEqual({ text: 'original', generation: 3 });
    expect(claim).toHaveBeenCalledTimes(2);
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
