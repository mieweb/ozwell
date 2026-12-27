import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import sharp from 'sharp';
import { defaults } from '../../src/config.js';
import { sessionInfo } from '../../src/device/session-info.js';
import type { DesktopSessionStatus } from '../../src/session.js';
import { ApiError } from '../../src/errors.js';
import { WindowsDesktop, windowsWindowId } from '../../src/windows/desktop.js';
import { createWindowsSessionProbe, type WindowsSessionProbe } from '../../src/windows/session.js';
import { WindowsA11y, windowsRole } from '../../src/windows/a11y.js';
import { WindowsConnectionError, type WindowsClient, type WindowInfo, type WindowStateOutput } from '../../src/windows/driver.js';

const log = pino({ level: 'silent' });
const desktops: WindowsDesktop[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(desktops.splice(0).map(desktop => desktop.stop()));
});

async function fixture(initial: DesktopSessionStatus['state'] = 'available', sessionProbe?: WindowsSessionProbe) {
  const image = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#cccccc' } }).png().toBuffer();
  // This HWND exceeds Number.MAX_SAFE_INTEGER. No SDK input may round it.
  const window: WindowInfo = { windowId: 9007199254740993n, pid: 100, appName: 'Fixture', title: 'Test document', bounds: { x: 10, y: 5, width: 40, height: 20 }, isOnScreen: true };
  const state: WindowStateOutput = { pid: 100, windowId: window.windowId, snapshotId: 'native1', appName: 'Fixture', elementsComplete: true, images: [], elements: [
    { elementIndex: 1n, depth: 0, role: 'Window', label: 'Test document' },
    { elementIndex: 2n, parentIndex: 1n, depth: 1, role: 'Button', label: 'Save', enabled: true, actions: ['invoke'], elementToken: 'native-token', frame: { x: 12, y: 10, w: 20, h: 10 } },
  ] };
  let cursor = { x: 0, y: 0 };
  const client = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    screen: vi.fn(async () => ({ width: 200, height: 100, scale: 1.5 })),
    capture: vi.fn(async () => ({ data: image, width: 200, height: 100, screenWidth: 200, screenHeight: 100 })),
    windows: vi.fn(async (): Promise<WindowInfo[]> => [window]), cursor: vi.fn(async () => ({ ...cursor })),
    click: vi.fn(async (x: number, y: number) => { cursor = { x, y }; }),
    move: vi.fn(async (x: number, y: number) => { cursor = { x, y }; }),
    scroll: vi.fn(async () => {}), type: vi.fn(async () => {}), press: vi.fn(async () => {}), hotkey: vi.fn(async () => {}),
    clipboardRead: vi.fn(async () => ({ text: 'clipboard fixture' })), clipboardWrite: vi.fn(async () => {}),
    windowState: vi.fn(async () => state), pressElement: vi.fn(async () => ({ effect: 0, route: 0 })),
  } satisfies WindowsClient;
  const session: DesktopSessionStatus = { state: initial, session_id: 'windows:3', session_generation: 'SID:3:logon1', user: { id: 'S-1-5-21-1001', name: 'Fixture' } };
  const probe = vi.fn(async () => ({ ...session }));
  const desktop = new WindowsDesktop(log, client, sessionProbe ?? probe);
  desktops.push(desktop);
  await desktop.start();
  return { desktop, client, probe, session, window, state };
}

describe('Windows native desktop', () => {
  it.each(['dispatch', 'readback'] as const)('does not use an older heartbeat to authorize %s after a lock', async boundary => {
    const evidence = { sessionId: 3, sid: 'S-1-5-21-123-1001', name: 'fixture', logonTime: '123', connectionState: 0, flags: 1, inputDesktop: 'Default' };
    const query = vi.fn(async () => ({ ...evidence }));
    const probe = createWindowsSessionProbe({ platform: 'win32', query });
    const { desktop, client } = await fixture('available', probe);
    let reply!: () => void;
    let heartbeat!: Promise<DesktopSessionStatus>;
    const lockDuringHeartbeat = () => {
      const sampled = { ...evidence };
      query.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve(sampled); }));
      heartbeat = desktop.sessionStatus();
      evidence.flags = 0;
    };
    if (boundary === 'dispatch') lockDuringHeartbeat();
    else client.clipboardRead.mockImplementationOnce(async () => {
      lockDuringHeartbeat();
      return { text: 'private' };
    });
    const result = boundary === 'dispatch' ? desktop.dispatch(driver => driver.click(1, 1)) : desktop.ctl().clipboard.read();
    // Let the final guard reach the still-pending heartbeat before its reply arrives.
    await new Promise(resolve => setImmediate(resolve));
    reply();
    expect((await heartbeat).state).toBe('available');
    await expect(result).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.click).not.toHaveBeenCalled();
    expect(client.clipboardRead).toHaveBeenCalledTimes(boundary === 'readback' ? 1 : 0);
    expect(desktop.status().display.connected).toBe(false);
  });

  it('discards window titles when the session locks during a native read', async () => {
    const { desktop, client, session, window } = await fixture();
    client.windows.mockImplementationOnce(async () => {
      session.state = 'locked';
      return [window];
    });
    await expect(desktop.ctl().windows.list()).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.windows).toHaveBeenCalledTimes(1);
  });

  it.each(['logon change', 'lock and unlock'])('discards clipboard data read across a %s without replay', async change => {
    const { desktop, client, session } = await fixture();
    client.clipboardRead.mockImplementationOnce(async () => {
      if (change === 'logon change') session.session_generation = 'logon2';
      else {
        session.state = 'locked';
        await desktop.sessionStatus();
        session.state = 'available';
      }
      return { text: 'private' };
    });
    await expect(desktop.ctl().clipboard.read()).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.clipboardRead).toHaveBeenCalledTimes(1);
  });

  it('maps resized screenshots into physical pixels without applying DPI scale twice', async () => {
    const { desktop, client } = await fixture();
    const capture = await desktop.screenshot({ max_dimension: 100 });
    expect(capture.entry.imageSize).toEqual({ width: 100, height: 50 });
    expect(capture.entry.nativeSize).toEqual({ width: 200, height: 100 });
    await desktop.pointerAction({ action: 'click', x: 10, y: 5, screenshot_id: capture.entry.id });
    expect(client.click).toHaveBeenCalledWith(20, 10, 'left', 1);
    expect((await desktop.displays())[0]).toMatchObject({ bounds: { width: 200, height: 100 }, scale: 1.5 });
  });

  it.each(['logon change', 'lock and unlock'])('discards a frame captured across a %s', async change => {
    const { desktop, client, session } = await fixture();
    const add = vi.spyOn(desktop.registry, 'add');
    const capture = client.capture.getMockImplementation()!;
    client.capture.mockImplementationOnce(async () => {
      const frame = await capture();
      if (change === 'logon change') session.session_generation = 'SID:3:logon2';
      else {
        session.state = 'locked';
        await desktop.sessionStatus();
        session.state = 'available';
      }
      return frame;
    });
    await expect(desktop.screenshot()).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(add).not.toHaveBeenCalled();
    await desktop.screenshot();
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('rechecks the session before registering a processed window crop', async () => {
    const { desktop, client, session, window } = await fixture();
    const add = vi.spyOn(desktop.registry, 'add');
    client.windows.mockImplementation(async () => {
      if (client.capture.mock.calls.length) session.session_generation = 'SID:3:logon2';
      return [window];
    });
    await expect(desktop.screenshot({ window: '0x20000000000001' })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(add).not.toHaveBeenCalled();
  });

  it.each(['click', 'move', 'scroll'] as const)('blocks %s when the logon changes after resolving screenshot coordinates', async action => {
    const { desktop, client, session, probe } = await fixture();
    const { entry } = await desktop.screenshot();
    client.cursor.mockImplementationOnce(async () => {
      // The cursor read completes in the original login. The next probe is at dispatch.
      probe.mockResolvedValueOnce({ ...session }).mockImplementationOnce(async () => ({ ...session, session_generation: 'logon2' }));
      return { x: 0, y: 0 };
    });
    await expect(desktop.pointerAction({ action, x: 10, y: 5, screenshot_id: entry.id })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(client[action]).not.toHaveBeenCalled();
  });

  it('preserves bigint HWNDs through legacy numeric controller handles and crop metadata', async () => {
    const { desktop, window } = await fixture();
    const listed = await desktop.ctl().windows.list();
    expect(listed[0].id).toBe('0x20000000000001');
    const handle = await desktop.ctl().windows.resolve(listed[0].id);
    expect(Number.isSafeInteger(handle)).toBe(true);
    expect((await desktop.ctl().windows.info(handle)).id).toBe(listed[0].id);
    const capture = await desktop.screenshot({ window: listed[0].id });
    expect(capture.entry).toMatchObject({ nativeSize: { width: 40, height: 20 }, origin: { x: 10, y: 5 }, window: { wid: handle, id: listed[0].id } });
    window.bounds.x++;
    await expect(desktop.pointerAction({ action: 'click', x: 1, y: 1, screenshot_id: capture.entry.id })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(windowsWindowId(listed[0].id)).toBe(window.windowId);
    expect(() => windowsWindowId(Number(window.windowId))).toThrow();
  });

  it('rejects reused HWND epochs and unsupported mutations', async () => {
    const { desktop, window } = await fixture();
    const first = (await desktop.ctl().windows.list())[0];
    window.pid = 101;
    await expect(desktop.ctl().windows.resolve(first.id, first.epoch)).rejects.toMatchObject({ reason: 'stale_handle' });
    await expect(desktop.ctl().windows.close(1)).rejects.toMatchObject({ reason: 'feature_unsupported' });
    await expect(desktop.pointerAction({ action: 'click', delivery: 'background', x: 1, y: 1 })).rejects.toMatchObject({ reason: 'would_require_activation' });
    await expect(desktop.pointerAction({ action: 'drag' })).rejects.toMatchObject({ reason: 'feature_unsupported' });
  });

  it.each(['new PID', 'observed disappearance'])('rejects a screenshot click after HWND reuse with unchanged bounds (%s)', async change => {
    const { desktop, client, window } = await fixture();
    const { entry } = await desktop.screenshot({ window: '0x20000000000001' });
    if (change === 'new PID') window.pid = 101;
    else {
      client.windows.mockResolvedValueOnce([]);
      await desktop.ctl().windows.list();
    }
    await expect(desktop.pointerAction({ action: 'click', x: 1, y: 1, screenshot_id: entry.id })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(client.click).not.toHaveBeenCalled();
  });

  it('discards a window crop if the HWND changes owner during capture', async () => {
    const { desktop, client, window } = await fixture();
    const capture = client.capture.getMockImplementation()!;
    client.capture.mockImplementationOnce(async () => { window.pid = 101; return capture(); });
    await expect(desktop.screenshot({ window: '0x20000000000001' })).rejects.toMatchObject({ reason: 'stale_geometry' });
  });

  it('recovers inventory and health on concurrent status polls after unlock without any input', async () => {
    const { desktop, client, session } = await fixture('locked');
    const config = defaults('neb');
    session.state = 'available';
    await sessionInfo({ desktop, config: { ...config, sharedAssets: ['shell'] } });
    expect(client.start).not.toHaveBeenCalled();
    const polls = await Promise.all([sessionInfo({ desktop, config }), sessionInfo({ desktop, config })]);
    expect(polls.map(status => status.desktop_available)).toEqual([true, true]);
    expect(desktop.status().display.connected).toBe(true);
    await desktop.sessionStatus();
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.screen).toHaveBeenCalledTimes(1);
    expect(client.type).not.toHaveBeenCalled();
    expect(client.capture).not.toHaveBeenCalled();
  });

  it('bounds status recovery, coalesces a stalled refresh and rejects a late result after relocking', async () => {
    const { desktop, client, session } = await fixture('locked');
    vi.useFakeTimers();
    let release!: () => void;
    client.screen.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { width: 200, height: 100, scale: 1 };
    });
    session.state = 'available';
    const poll = desktop.sessionStatus();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await poll).toMatchObject({ state: 'unavailable' });
    expect(await desktop.sessionStatus()).toMatchObject({ state: 'unavailable' });
    expect(client.screen).toHaveBeenCalledTimes(1);
    session.state = 'locked';
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop.status().display.connected).toBe(false);
    session.state = 'available';
    expect(await desktop.sessionStatus()).toMatchObject({ state: 'available' });
    expect(desktop.status().display.connected).toBe(true);
  });

  it('does not restart a stopped probe when a readiness check finishes late', async () => {
    const { desktop, client, session, probe } = await fixture('locked');
    vi.useFakeTimers();
    let release!: () => void;
    client.screen.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { width: 200, height: 100, scale: 1 };
    });
    session.state = 'available';
    const poll = desktop.sessionStatus();
    await vi.advanceTimersByTimeAsync(3000);
    await poll;
    await desktop.stop();
    probe.mockClear();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).not.toHaveBeenCalled();
    expect(desktop.status().display.connected).toBe(false);
  });

  it('keeps diagnostics available at locked startup and recovers only after verified availability', async () => {
    const { desktop, client, session } = await fixture('locked');
    expect(client.start).not.toHaveBeenCalled();
    expect(desktop.status().features.screenshot.available).toBe(false);
    expect(await desktop.sessionStatus()).toMatchObject({ state: 'locked', user: { id: session.user!.id } });
    await expect(desktop.keyboardAction({ action: 'type', text: 'blocked' })).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.type).not.toHaveBeenCalled();
    session.state = 'available';
    await desktop.keyboardAction({ action: 'type', text: 'now available' });
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.type).toHaveBeenCalledWith('now available');
    expect(desktop.status().features.input.available).toBe(true);
  });

  it.each(['locked', 'inactive', 'unavailable', 'unknown'] as const)('blocks all native surfaces when session is %s', async state => {
    const { desktop, client, session } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    session.state = state;
    for (const operation of [() => desktop.screenshot(), () => desktop.pointerAction({ action: 'click', x: 1, y: 1 }), () => desktop.ctl().windows.list(), () => desktop.ctl().clipboard.read(), () => desktop.ctl().clipboard.write({ text: 'blocked' }), () => a11y.tree()]) {
      await expect(operation()).rejects.toMatchObject({ reason: 'target_unavailable' });
    }
    expect(client.capture).not.toHaveBeenCalled();
    expect(client.click).not.toHaveBeenCalled();
    expect(client.windows).not.toHaveBeenCalled();
    expect(client.clipboardWrite).not.toHaveBeenCalled();
    expect((await a11y.capability()).available).toBe(false);
  });

  it('rechecks queued input and never sends it after a lock', async () => {
    const { desktop, client, session } = await fixture();
    let release!: () => void;
    client.type.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); });
    const first = desktop.keyboardAction({ action: 'type', text: 'first' });
    const firstOutcome = first.catch(error => error);
    await vi.waitFor(() => expect(client.type).toHaveBeenCalledTimes(1));
    const second = desktop.pointerAction({ action: 'click', x: 5, y: 5 });
    const secondOutcome = second.catch(error => error);
    session.state = 'locked';
    release();
    expect(await firstOutcome).toMatchObject({ reason: 'target_unavailable', message: expect.stringContaining('completion unknown') });
    expect(await secondOutcome).toMatchObject({ reason: 'target_unavailable' });
    expect(client.click).not.toHaveBeenCalled();
    expect(client.type).toHaveBeenCalledTimes(1);
  });

  it('rejects an available-to-available session change during the initial pointer lookup', async () => {
    const { desktop, client, session } = await fixture();
    client.screen.mockImplementationOnce(async () => {
      session.session_generation = 'logon2';
      return { width: 200, height: 100, scale: 1 };
    });
    await expect(desktop.pointerAction({ action: 'click', x: 1, y: 1 })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(client.click).not.toHaveBeenCalled();
  });

  it('does not rebind queued keystrokes to another available logon', async () => {
    const { desktop, client, session } = await fixture();
    const earlier = desktop.runInput(async () => {
      session.session_generation = 'logon2';
      await desktop.sessionStatus();
    });
    const queued = desktop.keyboardAction({ action: 'type', text: 'private' });
    await earlier;
    await expect(queued).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.type).not.toHaveBeenCalled();
  });

  it('rechecks the native session after driver initialization before dispatch', async () => {
    const { desktop, client, session } = await fixture('locked');
    session.state = 'available';
    client.start.mockImplementationOnce(async () => { session.session_generation = 'logon2'; });
    await expect(desktop.ctl().clipboard.write({ text: 'private' })).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.clipboardWrite).not.toHaveBeenCalled();
  });

  it('does not type into a replacement session detected by the final input probe', async () => {
    const { desktop, client, probe, session } = await fixture();
    client.cursor.mockImplementationOnce(async () => {
      probe.mockResolvedValueOnce({ ...session }).mockImplementationOnce(async () => ({ ...session, session_generation: 'logon2' }));
      return { x: 0, y: 0 };
    });
    await expect(desktop.keyboardAction({ action: 'type', text: 'private' })).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.type).not.toHaveBeenCalled();
  });

  it.each(['press', 'hotkey'] as const)('stops a repeated %s on session change between keys', async action => {
    const { desktop, client, session } = await fixture();
    vi.useFakeTimers();
    const result = desktop.keyboardAction({ action, key: 'a', repeat: 2, delay_ms: 50 });
    const rejected = expect(result).rejects.toMatchObject({ reason: 'target_unavailable' });
    await vi.advanceTimersByTimeAsync(1);
    expect(client[action]).toHaveBeenCalledTimes(1);
    session.session_generation = 'logon2';
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(client[action]).toHaveBeenCalledTimes(1);
  });

  it('stops diagonal scrolling if the session changes between native axis commands', async () => {
    const { desktop, client, session } = await fixture();
    client.scroll.mockImplementationOnce(async () => { session.session_generation = 'logon2'; });
    await expect(desktop.pointerAction({ action: 'scroll', x: 1, y: 1, dx: 1, dy: 1 })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(client.scroll).toHaveBeenCalledExactlyOnceWith(1, 1, 1, 0);
  });

  it('does not retry a disconnected mutation; a later call may reconnect', async () => {
    const { desktop, client } = await fixture();
    client.click.mockRejectedValueOnce(new WindowsConnectionError('completion unknown', 'input'));
    await expect(desktop.pointerAction({ action: 'click', x: 1, y: 1 })).rejects.toThrow('completion unknown');
    expect(client.click).toHaveBeenCalledTimes(1);
    expect(desktop.status().features.input.available).toBe(false);
    await desktop.pointerAction({ action: 'click', x: 2, y: 2 });
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(client.click).toHaveBeenCalledTimes(2);
  });
});

describe('Windows UI Automation snapshots', () => {
  it.each(['successful', 'uncertain'])('keeps %s presses consumed when the driver reuses its snapshot ID', async outcome => {
    const { desktop, client, window } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const first = await a11y.tree();
    const pressFirst = () => a11y.act(first.snapshot_id, first.nodes[1].element_id, 'press');
    if (outcome === 'uncertain') {
      // A missing acknowledgement need not disconnect the driver or change the login.
      client.pressElement.mockRejectedValueOnce(new ApiError('internal', 'missing action acknowledgement'));
      await expect(pressFirst()).rejects.toThrow('missing action acknowledgement');
    } else await expect(pressFirst()).resolves.toMatchObject({ ok: true });

    const next = await a11y.tree(); // The fixture returns the same native ID and token.
    expect(next.snapshot_id).not.toBe(first.snapshot_id);
    await expect(pressFirst()).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(client.pressElement).toHaveBeenCalledTimes(1);
    await expect(a11y.act(next.snapshot_id, next.nodes[1].element_id, 'press')).resolves.toMatchObject({ ok: true });
    expect(client.pressElement).toHaveBeenCalledTimes(2);
    expect(client.pressElement).toHaveBeenLastCalledWith(100, window.windowId, 'native-token', 'native1');
  });

  it('rejects a superseded snapshot and allows only one concurrent press on its replacement', async () => {
    const { desktop, client } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const old = await a11y.tree();
    const current = await a11y.tree();
    await expect(a11y.act(old.snapshot_id, old.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    const press = () => a11y.act(current.snapshot_id, current.nodes[1].element_id, 'press');
    const results = await Promise.allSettled([press(), press()]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'fulfilled', value: { ok: true, action: 'press' } }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ reason: 'stale_snapshot' }) }),
    ]));
    expect(client.pressElement).toHaveBeenCalledOnce();
  });

  it('rejects a handle invalidated while the native window lookup is pending', async () => {
    const { desktop, client, window } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const tree = await a11y.tree();
    client.windows.mockImplementationOnce(async () => { await a11y.close(); return [window]; });
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(client.pressElement).not.toHaveBeenCalled();
  });

  it.each(['window lookup', 'final probe'])('rejects an old token if the session changes during the %s', async step => {
    const { desktop, client, session, probe, window } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const tree = await a11y.tree();
    client.windows.mockImplementationOnce(async () => {
      if (step === 'window lookup') session.session_generation = 'logon2';
      else probe.mockResolvedValueOnce({ ...session }).mockImplementationOnce(async () => ({ ...session, session_generation: 'logon2' }));
      return [window];
    });
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(client.pressElement).not.toHaveBeenCalled();
  });

  it('stops UIA enumeration on helper disconnect but skips a single closed window', async () => {
    const { desktop, client, window } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    client.windowState.mockRejectedValueOnce(new ApiError('target_unavailable', 'window closed', { feature: 'a11y' }));
    await expect(a11y.tree()).resolves.toMatchObject({ truncated: true, nodes: [] });
    client.windows.mockResolvedValueOnce([window, { ...window, windowId: 2n }]);
    const disconnected = new WindowsConnectionError('driver disconnected', 'a11y');
    client.windowState.mockRejectedValueOnce(disconnected);
    await expect(a11y.tree()).rejects.toBe(disconnected);
    expect(client.windowState).toHaveBeenCalledTimes(2);
    expect(client.start).toHaveBeenCalledTimes(1);
  });

  it('normalizes UIA roles and uses exact token, HWND, PID and native snapshot', async () => {
    const { desktop, client, window } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const tree = await a11y.tree({ window: '0x20000000000001' });
    expect(tree.nodes[1]).toMatchObject({ role: 'button', native_role: 'Button', name: 'Save', actions: ['press'], bounds: { x: 12, y: 10, width: 20, height: 10 }, parent_id: tree.nodes[0].element_id });
    expect(windowsRole('ControlType.Edit')).toBe('text_field');
    await a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press');
    expect(client.pressElement).toHaveBeenCalledWith(100, window.windowId, 'native-token', 'native1');
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(client.click).not.toHaveBeenCalled();
  });

  it('invalidates snapshots across lock/unlock and OS-login changes', async () => {
    const { desktop, client, session } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const tree = await a11y.tree();
    session.state = 'locked';
    await desktop.sessionStatus();
    session.state = 'available';
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    const second = await a11y.tree();
    session.session_generation = 'SID:3:logon2';
    await expect(a11y.act(second.snapshot_id, second.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(client.pressElement).not.toHaveBeenCalled();
  });

  it('honors depth budgets and never falls back to foreground input on a refusal', async () => {
    const { desktop, client } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const shallow = await a11y.tree({ max_depth: 0 });
    expect(shallow.nodes).toHaveLength(1);
    expect(shallow.truncated).toBe(true);
    const tree = await a11y.tree();
    client.pressElement.mockRejectedValueOnce(new ApiError('permission_denied', 'UIPI refused'));
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(client.click).not.toHaveBeenCalled();
    expect(client.move).not.toHaveBeenCalled();
  });
});
