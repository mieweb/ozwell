import sharp from 'sharp';
import type { Logger } from 'pino';
import type { DesktopBackend, DesktopStatus, WindowController, ClipboardController } from '../backend.js';
import type { DesktopSessionStatus } from '../session.js';
import type { ScreenshotOptions, ScreenshotResult, PointerRequest, KeyboardRequest, InputResult } from '../desktop.js';
import type { WindowInfo } from '../x11/windows.js';
import type { ClipboardContent } from '../x11/clipboard.js';
import { ScreenshotRegistry, checkScreenshotWindow, fitSize, resolvePoint, screenshotWindow, type ScreenshotWindow } from '../coords.js';
import { CONTENT_TYPES } from '../image.js';
import { ApiError, unsupported } from '../errors.js';
import { EventBus, Presence, type Principal } from '../presence/index.js';
import { SdkWindowsClient, validateWindowsScroll, WindowsConnectionError, type WindowsClient, type WindowInfo as NativeWindow } from './driver.js';
import { createWindowsSessionProbe, type WindowsSessionProbe } from './session.js';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
interface SessionGuard { epoch: number; stale?: 'stale_geometry' | 'stale_snapshot' }
const hex = (id: bigint) => `0x${id.toString(16)}`;
export function windowsWindowId(id: string | number | bigint): bigint {
  if (typeof id === 'number' && (!Number.isSafeInteger(id) || id <= 0)) throw new ApiError('invalid_request', 'Windows window IDs must be exact positive integers or hexadecimal strings');
  if (typeof id === 'string' && !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(id)) throw new ApiError('invalid_request', `invalid Windows window id: ${id}`);
  let value: bigint;
  try { value = BigInt(id); } catch { throw new ApiError('invalid_request', 'invalid Windows window id'); }
  if (value <= 0n || value > 0xffff_ffff_ffff_ffffn) throw new ApiError('invalid_request', 'Windows window id is out of range');
  return value;
}

/** One Windows logon session. The shell and service transport do not depend on this desktop's availability. */
export class WindowsDesktop implements DesktopBackend {
  readonly kind = 'windows' as const;
  readonly displayName = 'windows:primary';
  readonly bus = new EventBus();
  readonly presence = new Presence(this.bus);
  readonly registry = new ScreenshotRegistry();
  private connected = false;
  private readyEpoch = -1;
  private stopped = false;
  private recovery?: Promise<void>;
  private lastError: string | null = 'Windows desktop has not connected';
  private geometry = { width: 0, height: 0, scale: 1 };
  private geometryEpoch = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private clipboardGeneration = 0;
  private session: DesktopSessionStatus = { state: 'unknown', session_id: 'windows:unknown', session_generation: 'unknown' };
  /** Changes after observed lock/availability or OS-login changes; invalidates cached UI handles. */
  sessionEpoch = 0;
  private readonly identities = new Map<bigint, { pid?: number; epoch: number; present: boolean; handle: number }>();
  private readonly handles = new Map<number, bigint>();
  private nextHandle = 0;
  private readonly windows: WindowController;
  private readonly clipboard: ClipboardController;

  constructor(readonly log: Logger, private readonly driver: WindowsClient = new SdkWindowsClient(), private readonly probe: WindowsSessionProbe = createWindowsSessionProbe()) {
    const noWindowMutation = async () => { throw unsupported('windows', 'native window mutations are not implemented in the Windows backend'); };
    this.windows = {
      list: async () => (await this.nativeWindows()).map(window => this.windowInfo(window)),
      resolve: (id, epoch) => this.resolveWindow(id, epoch),
      info: async handle => this.windowInfo(await this.windowForHandle(handle)),
      bounds: async handle => ({ ...(await this.windowForHandle(handle)).bounds }),
      setBounds: noWindowMutation, activate: noWindowMutation, minimize: noWindowMutation,
      maximize: noWindowMutation, restore: noWindowMutation, close: noWindowMutation,
    };
    this.clipboard = {
      read: async () => ({ ...await this.nativeCall(client => client.clipboardRead()), generation: this.clipboardGeneration }),
      write: content => this.writeClipboard(content),
    };
  }

  private async readSession(fresh = false): Promise<DesktopSessionStatus> {
    if (this.stopped) return { ...this.session, state: 'unavailable', reason: 'Windows desktop stopped' };
    let next: DesktopSessionStatus;
    try { next = await this.probe({ fresh }); }
    catch { next = { state: 'unknown', session_id: this.session.session_id, session_generation: this.session.session_generation, reason: 'Windows session probe failed' }; }
    if (next.state !== this.session.state || next.session_id !== this.session.session_id || next.session_generation !== this.session.session_generation) {
      this.sessionEpoch++;
      this.geometryEpoch++;
      this.bus.publish('session.changed', next);
      for (const entry of this.identities.values()) entry.present = false;
    }
    this.session = next;
    return { ...next, ...(next.user ? { user: { ...next.user } } : {}) };
  }

  async sessionStatus(): Promise<DesktopSessionStatus> {
    const session = await this.readSession();
    if (session.state !== 'available' || (this.connected && this.readyEpoch === this.sessionEpoch)) return session;
    // A new login or unlock needs fresh geometry. Share one read-only refresh
    // across status probes, even if the driver outlives the heartbeat deadline.
    if (!this.recovery) {
      let timer: NodeJS.Timeout;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Windows desktop readiness check timed out')), 3000);
      });
      const refresh = this.refresh({ epoch: this.sessionEpoch }).finally(() => {
        clearTimeout(timer);
        this.recovery = undefined;
      });
      this.recovery = Promise.race([refresh, timeout]);
    }
    try { await this.recovery; }
    catch (error) {
      if (this.session.state === 'available') {
        this.lastError = error instanceof Error ? error.message : String(error);
        return { ...this.session, state: 'unavailable', reason: this.lastError };
      }
    }
    return { ...this.session };
  }

  async requireAvailable(): Promise<DesktopSessionStatus> {
    const session = await this.readSession(true);
    if (session.state !== 'available') throw new ApiError('target_unavailable', session.reason ?? `Windows desktop session is ${session.state}`, { feature: 'desktop' });
    return session;
  }

  async start() {
    this.stopped = false;
    try {
      await this.refresh();
      this.lastError = null;
      this.bus.publish('display.connected', { width: this.geometry.width, height: this.geometry.height });
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.log.warn({ err: this.lastError }, 'Windows desktop unavailable; HTTP and shell services remain independent');
    }
  }

  async stop() {
    // A timed-out readiness check can still be inside the native driver.
    // Prevent its eventual result from reconnecting or restarting the probe.
    this.stopped = true;
    this.sessionEpoch++;
    this.geometryEpoch++;
    await this.queue.catch(() => undefined);
    this.presence.dispose();
    try { await this.driver.stop(); }
    finally { await this.probe.close?.(); this.connected = false; }
  }

  async nativeCall<T>(operation: (client: WindowsClient) => Promise<T>, guard?: SessionGuard): Promise<T> {
    return this.callDriver(operation, 'read', guard);
  }

  async dispatch<T>(operation: (client: WindowsClient) => Promise<T>, guard?: SessionGuard): Promise<T> {
    return this.callDriver(operation, 'write', guard);
  }

  private requireEpoch(guard: SessionGuard) {
    if (this.stopped || this.sessionEpoch !== guard.epoch) throw new ApiError(guard.stale ?? 'target_unavailable', 'The Windows session changed; inspect current state before retrying', { feature: 'desktop' });
  }

  private async callDriver<T>(operation: (client: WindowsClient) => Promise<T>, kind: 'read' | 'write', guard?: SessionGuard): Promise<T> {
    await this.requireAvailable();
    const expected = guard ?? { epoch: this.sessionEpoch };
    try {
      if (!this.connected) {
        this.requireEpoch(expected);
        await this.driver.start();
        await this.requireAvailable();
      }
      this.requireEpoch(expected);
      const result = await operation(this.driver);
      // Never release observations from an old session. Writes may already
      // have taken effect, so do not turn them into a retryable read failure.
      if (kind === 'read') {
        await this.requireAvailable();
        this.requireEpoch(expected);
      }
      if (expected.epoch === this.sessionEpoch) {
        this.connected = true;
        this.lastError = null;
      }
      return result;
    } catch (error) {
      if (error instanceof WindowsConnectionError) {
        this.connected = false;
        this.lastError = error.message;
        this.geometryEpoch++;
        this.sessionEpoch++;
        this.bus.publish('display.disconnected', { error: this.lastError });
      }
      throw error;
    }
  }

  runInput<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private runSessionInput<T>(operation: (guard: SessionGuard) => Promise<T>, stale?: SessionGuard['stale']) {
    // Pin an already verified session before waiting in the input queue. A
    // previously locked desktop needs a fresh available probe on first use.
    const epoch = this.session.state === 'available' ? this.sessionEpoch : undefined;
    return this.runInput(async () => {
      if (epoch === undefined) await this.requireAvailable();
      return operation({ epoch: epoch ?? this.sessionEpoch, stale });
    });
  }
  async accessibilityAvailable() { return this.nativeCall(async () => true); }
  private requireGeometryEpoch(expected: number) {
    // The epoch also advances on an observed lock, logon change or disconnect.
    if (this.geometryEpoch !== expected) throw new ApiError('stale_geometry', 'Windows session or display changed; take a new screenshot');
  }
  private updateGeometry(width: number, height: number, scale = this.geometry.scale) {
    if (![width, height, scale].every(value => Number.isFinite(value) && value > 0)) throw unsupported('screenshot', 'Cua Driver returned invalid primary-display geometry');
    this.readyEpoch = this.sessionEpoch;
    if (width !== this.geometry.width || height !== this.geometry.height || scale !== this.geometry.scale) {
      this.geometry = { width, height, scale };
      this.geometryEpoch++;
      this.bus.publish('display.geometry', { width, height, geometry_epoch: this.geometryEpoch });
    }
  }
  private async refresh(guard?: SessionGuard) {
    const screen = await this.nativeCall(client => client.screen(), guard);
    if (guard) this.requireEpoch(guard);
    this.updateGeometry(screen.width, screen.height, screen.scale);
  }

  status(): DesktopStatus {
    const ready = this.connected && this.readyEpoch === this.sessionEpoch && this.session.state === 'available';
    const reason = this.session.state === 'available' ? this.lastError ?? 'Windows desktop is not connected' : this.session.reason ?? `Windows desktop session is ${this.session.state}`;
    const feature = (available: boolean, limitation: string) => ({ available, limitation: available ? limitation : reason });
    return {
      display: { name: this.displayName, connected: ready, ...(ready ? { width: this.geometry.width, height: this.geometry.height, depth: 32, geometry_epoch: this.geometryEpoch } : {}), error: ready ? null : reason },
      extensions: [],
      features: {
        screenshot: feature(ready, 'Primary display only; physical-pixel coordinates; window screenshots are crops of the desktop and can include occluding windows'),
        input: feature(ready, 'Foreground click, move, line scroll, type, press and hotkey; no held keys/buttons, drag or secure/elevated desktop input'),
        windows: feature(ready, 'Window discovery and bounds; focus/maximized state and window mutations are unsupported'),
        clipboard: feature(ready, 'Plain text only; generation tracks Ozwell writes'),
        damage: { available: false, limitation: 'native damage events are not implemented' },
        clipboard_events: { available: false, limitation: 'external clipboard changes are not observed' },
        background_delivery: { available: false, limitation: 'Pointer/keyboard use foreground delivery; native UIA token press is separately attempted without foreground fallback' },
        vnc: { available: false, limitation: 'Native streaming is not implemented; use screenshot preview' },
      },
    };
  }

  ctl() { return { windows: this.windows, clipboard: this.clipboard }; }
  async displays() {
    await this.refresh();
    return [{ id: 'primary', name: 'Primary Windows display', primary: true, bounds: { x: 0, y: 0, width: this.geometry.width, height: this.geometry.height }, scale: this.geometry.scale }];
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    if (options.cursor || options.ocr) throw unsupported('screenshot', 'Cursor capture and OCR are not implemented in the Windows backend');
    await this.requireAvailable();
    const guard: SessionGuard = { epoch: this.sessionEpoch, stale: 'stale_geometry' };
    const startingEpoch = this.geometryEpoch;
    let window: ScreenshotWindow | undefined;
    if (options.window) {
      const wid = await this.windows.resolve(options.window);
      window = screenshotWindow(wid, this.windowInfo(await this.windowForHandle(wid, guard)));
    }
    const capture = await this.nativeCall(client => client.capture(), guard);
    this.requireGeometryEpoch(startingEpoch);
    this.updateGeometry(capture.screenWidth, capture.screenHeight);
    const geometryEpoch = this.geometryEpoch;
    if (capture.width !== capture.screenWidth || capture.height !== capture.screenHeight) throw new ApiError('internal', 'Windows native capture must use full physical-pixel resolution');
    const root = { width: capture.screenWidth, height: capture.screenHeight };
    let region = options.region ?? { x: 0, y: 0, w: root.width, h: root.height };
    if (window) {
      checkScreenshotWindow(window, this.windowInfo(await this.windowForHandle(window.wid, guard)));
      const { bounds } = window;
      region = { x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height };
    }
    if (![region.x, region.y, region.w, region.h].every(Number.isFinite) || region.x < 0 || region.y < 0 || region.w <= 0 || region.h <= 0 || region.x + region.w > root.width || region.y + region.h > root.height) throw new ApiError('invalid_request', 'capture region must fit entirely on the primary display');
    const left = Math.round(region.x), top = Math.round(region.y), width = Math.round(region.x + region.w) - left, height = Math.round(region.y + region.h) - top;
    if (width < 1 || height < 1) throw new ApiError('invalid_request', 'capture region is smaller than one physical pixel');
    const fit = fitSize(width, height, options.max_dimension), format = options.format ?? 'png';
    let image = sharp(capture.data).extract({ left, top, width, height });
    if (width !== fit.width || height !== fit.height) image = image.resize(fit.width, fit.height, { fit: 'fill' });
    if (format === 'jpeg') image = image.jpeg({ quality: options.quality ?? 80 });
    else if (format === 'webp') image = image.webp({ quality: options.quality ?? 80 });
    else image = image.png();
    const data = await image.toBuffer();
    await this.requireAvailable();
    this.requireGeometryEpoch(geometryEpoch);
    const entry = this.registry.add({ origin: { x: region.x, y: region.y }, scale: region.w / fit.width, imageSize: { width: fit.width, height: fit.height }, nativeSize: { width: region.w, height: region.h }, root, geometryEpoch, window });
    return { data, contentType: CONTENT_TYPES[format], format, entry };
  }

  private async nativeWindows(guard?: SessionGuard) {
    const windows = await this.nativeCall(client => client.windows(), guard);
    const present = new Set<bigint>();
    for (const window of windows) {
      const id = windowsWindowId(window.windowId);
      present.add(id);
      const previous = this.identities.get(id);
      const handle = previous?.handle ?? ++this.nextHandle;
      this.handles.set(handle, id);
      this.identities.set(id, { pid: window.pid, epoch: previous ? previous.epoch + (!previous.present || previous.pid !== window.pid ? 1 : 0) : 0, present: true, handle });
    }
    for (const [id, entry] of this.identities) if (!present.has(id)) entry.present = false;
    return windows;
  }
  async nativeWindow(id: bigint, guard?: SessionGuard): Promise<NativeWindow> {
    const window = (await this.nativeWindows(guard)).find(window => window.windowId === id);
    if (!window) throw new ApiError('target_unavailable', `window ${hex(id)} does not exist`);
    return window;
  }
  private async windowForHandle(handle: number, guard?: SessionGuard) {
    const id = this.handles.get(handle);
    if (id === undefined) throw new ApiError('stale_handle', 'Windows window handle is unknown; list windows again');
    return this.nativeWindow(id, guard);
  }
  private windowInfo(window: NativeWindow): WindowInfo {
    return { id: hex(window.windowId), epoch: this.identities.get(window.windowId)?.epoch ?? 0, title: window.title, app: window.appName || null, app_instance: null, pid: window.pid ?? null, bounds: { ...window.bounds }, focused: null, minimized: window.minimized ?? false, maximized: null };
  }
  private async resolveWindow(id: string | number, epoch?: number) {
    const nativeId = windowsWindowId(id);
    await this.nativeWindow(nativeId);
    const identity = this.identities.get(nativeId)!;
    if (epoch !== undefined && identity.epoch !== epoch) throw new ApiError('stale_handle', `window ${hex(nativeId)} epoch is stale`);
    return identity.handle;
  }
  private async writeClipboard(content: ClipboardContent) {
    if (content.image_png_base64 !== undefined) throw unsupported('clipboard', 'Windows image clipboard is not implemented');
    if (content.text === undefined) throw new ApiError('invalid_request', 'provide clipboard text');
    await this.dispatch(client => client.clipboardWrite(content.text!));
    const generation = ++this.clipboardGeneration;
    this.bus.publish('clipboard.changed', { generation, owner_is_self: true });
    return generation;
  }
  async cursor() { return { ...await this.nativeCall(client => client.cursor()), window: null }; }

  private async point(request: Pick<PointerRequest, 'x' | 'y' | 'space' | 'screenshot_id' | 'window'>) {
    if (request.x === undefined && request.y === undefined) return null;
    if (request.x === undefined || request.y === undefined || !Number.isFinite(request.x) || !Number.isFinite(request.y)) throw new ApiError('invalid_request', 'provide finite x and y coordinates');
    const window = request.window === undefined ? undefined : await this.windows.resolve(request.window);
    return resolvePoint({ ...request, x: request.x, y: request.y, window }, {
      root: this.geometry, geometryEpoch: this.geometryEpoch, registry: this.registry,
      windowBounds: handle => this.windows.bounds(handle), windowInfo: handle => this.windows.info(handle),
    });
  }
  private rejectBackground(delivery?: string) { if (delivery === 'background') throw new ApiError('would_require_activation', 'Windows pointer/keyboard actions target the foreground; use a supported UIA press for background control'); }
  private async finish(before: { x: number; y: number }, principal: Principal | null, guard: SessionGuard): Promise<InputResult> {
    let cursor: { x: number; y: number };
    try { cursor = await this.nativeCall(client => client.cursor(), guard); }
    catch (error) {
      throw new ApiError('target_unavailable', `Windows input may have completed; the subsequent cursor observation failed (completion unknown). Inspect the desktop before retrying: ${error instanceof Error ? error.message : String(error)}`, { feature: 'input' });
    }
    if (principal?.kind === 'agent') {
      const participant = this.presence.join({ name: principal.name ?? principal.id ?? 'agent', kind: 'agent', key: `windows:${principal.id ?? principal.name ?? 'agent'}` });
      this.presence.cursor(participant.participant_id, cursor.x / Math.max(1, this.geometry.width - 1), cursor.y / Math.max(1, this.geometry.height - 1), true);
    }
    return { delivery: 'foreground', pointer_moved: cursor.x !== before.x || cursor.y !== before.y, focus_changed: null, cursor };
  }
  async pointerAction(request: PointerRequest, principal: Principal | null = null): Promise<InputResult> {
    this.rejectBackground(request.delivery);
    if (request.action === 'down' || request.action === 'up' || request.action === 'drag' || request.button === 'back' || request.button === 'forward' || request.modifiers?.length || request.duration_ms || request.unit === 'pixel') throw unsupported('input', 'Windows held buttons, drag, extra buttons, modifiers, duration and pixel scroll are not implemented');
    const button = request.button ?? 'left';
    if (request.count !== undefined && (!Number.isInteger(request.count) || request.count < 1 || request.count > 3)) throw new ApiError('invalid_request', 'Windows click count must be between 1 and 3');
    return this.runSessionInput(async guard => {
      await this.refresh(guard);
      const geometryEpoch = this.geometryEpoch;
      const before = await this.nativeCall(client => client.cursor(), guard);
      const target = await this.point(request);
      const point = target ?? before;
      if (point.x < 0 || point.y < 0 || point.x >= this.geometry.width || point.y >= this.geometry.height) throw new ApiError('invalid_request', 'input must target the primary display');
      const send = (dx = 0, dy = 0) => this.dispatch(client => {
        this.requireGeometryEpoch(geometryEpoch);
        if (request.action === 'move') {
          if (!target) throw new ApiError('invalid_request', 'move requires x and y');
          return client.move(point.x, point.y);
        }
        if (request.action === 'click') return client.click(point.x, point.y, button, request.count ?? 1);
        if (request.action === 'scroll') return client.scroll(point.x, point.y, dx, dy);
        throw new ApiError('invalid_request', `unknown pointer action: ${request.action}`);
      }, guard);
      if (request.action === 'scroll' && request.dx && request.dy) {
        // The SDK dispatches each axis separately. Validate both before the first command.
        validateWindowsScroll(request.dx, request.dy);
        await send(request.dx, 0);
        await send(0, request.dy);
      } else await send(request.dx, request.dy);
      return this.finish(before, principal, guard);
    }, 'stale_geometry');
  }
  async keyboardAction(request: KeyboardRequest, principal: Principal | null = null): Promise<InputResult> {
    this.rejectBackground(request.delivery);
    if (request.action === 'down' || request.action === 'up' || request.mode === 'paste') throw unsupported('input', 'Windows held keys and explicit clipboard-paste mode are not implemented');
    const repeat = request.repeat ?? 1;
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) throw new ApiError('invalid_request', 'repeat must be an integer between 1 and 100');
    return this.runSessionInput(async guard => {
      await this.refresh(guard);
      const before = await this.nativeCall(client => client.cursor(), guard);
      if (request.action === 'type') {
        if (typeof request.text !== 'string') throw new ApiError('invalid_request', 'type requires text');
        if (request.text.length > 100_000) throw new ApiError('limit_exceeded', 'text too long');
        if (request.modifiers?.length || request.delay_ms) throw unsupported('input', 'type modifiers and character delay are unsupported');
        await this.dispatch(client => client.type(request.text!), guard);
      } else if (request.action === 'press' || request.action === 'hotkey') {
        if (request.action === 'press' && !request.key) throw new ApiError('invalid_request', 'press requires key');
        const keys = [...request.modifiers ?? [], ...request.keys ?? (request.key ? [request.key] : [])];
        if (request.action === 'hotkey' && !keys.length) throw new ApiError('invalid_request', 'hotkey requires keys');
        for (let i = 0; i < repeat; i++) {
          if (request.action === 'press') await this.dispatch(client => client.press(request.key!, request.modifiers ?? []), guard);
          else await this.dispatch(client => client.hotkey(keys), guard);
          if (request.delay_ms) await sleep(request.delay_ms);
        }
      } else throw new ApiError('invalid_request', `unknown keyboard action: ${request.action}`);
      return this.finish(before, principal, guard);
    });
  }
  async launchApp(_command: string, _args?: string[], _env?: Record<string, string>, _cwd?: string): Promise<{ pid: number }> { throw unsupported('apps', 'Windows native app launch is not implemented; use the separately authorized shell API'); }
  async open(_target: string): Promise<{ pid: number }> { throw unsupported('apps', 'Windows native open-target is not implemented; use the separately authorized shell API'); }
}
