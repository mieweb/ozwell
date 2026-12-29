import { Message, sessionBus, Variant, type MessageBus } from '@jellybrick/dbus-next';
import type { Logger } from 'pino';
import { ApiError, unsupported } from '../errors.js';
import type { Desktop } from '../desktop.js';
import { getProperty, parseWindowId } from '../x11/windows.js';
import { withSpan } from '../tracing.js';
import { markDesktopDispatch } from '../device/dispatch.js';

type Ref = [string, string]; // [bus name, object path]

const CALL_TIMEOUT_MS = 5000;
const MAX_INFLIGHT = 24;
interface BusCalls { inflight: number; waiting: Set<() => void> }

async function withDeadline<T>(request: Promise<T>, method: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout calling ${method}`)), CALL_TIMEOUT_MS);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

const STATES = [
  'invalid', 'active', 'armed', 'busy', 'checked', 'collapsed', 'defunct', 'editable', 'enabled', 'expandable',
  'expanded', 'focusable', 'focused', 'has_tooltip', 'horizontal', 'iconified', 'modal', 'multi_line', 'multiselectable',
  'opaque', 'pressed', 'resizable', 'selectable', 'selected', 'sensitive', 'showing', 'single_line', 'stale', 'transient',
  'vertical', 'visible', 'manages_descendants', 'indeterminate', 'required', 'truncated', 'animated', 'invalid_entry',
  'supports_autocompletion', 'selectable_text', 'is_default', 'visited', 'checkable', 'has_popup', 'read_only',
];

/** AT-SPI role name → stable vocabulary. Unmapped roles pass through with spaces → underscores. */
const ROLE_MAP: Record<string, string> = {
  'push button': 'button', 'toggle button': 'toggle_button', 'check box': 'checkbox', 'radio button': 'radio',
  'entry': 'text_field', 'password text': 'text_field', 'text box': 'text_field', 'search box': 'text_field', 'generic': 'group', 'text': 'text', 'paragraph': 'text', 'label': 'label',
  'menu bar': 'menubar', 'menu': 'menu', 'menu item': 'menuitem', 'check menu item': 'menuitem_checkbox',
  'radio menu item': 'menuitem_radio', 'combo box': 'combobox', 'list': 'list', 'list box': 'list', 'list item': 'listitem',
  'page tab list': 'tablist', 'page tab': 'tab', 'tool bar': 'toolbar', 'tool tip': 'tooltip', 'scroll bar': 'scrollbar',
  'slider': 'slider', 'spin button': 'spinbutton', 'progress bar': 'progressbar', 'frame': 'window', 'window': 'window',
  'dialog': 'dialog', 'alert': 'alert', 'panel': 'group', 'filler': 'group', 'section': 'group', 'image': 'image',
  'icon': 'image', 'link': 'link', 'heading': 'heading', 'table': 'table', 'table cell': 'cell', 'tree': 'tree',
  'tree table': 'treegrid', 'tree item': 'treeitem', 'table row': 'row', 'column header': 'columnheader',
  'row header': 'rowheader', 'document frame': 'document', 'document web': 'document', 'application': 'application',
  'separator': 'separator', 'status bar': 'status', 'scroll pane': 'scroll_area', 'viewport': 'group',
  'split pane': 'split_group', 'canvas': 'canvas', 'terminal': 'terminal', 'desktop frame': 'desktop',
};
export const mapRole = (r: string, states: string[] = []) => r === 'text' && states.includes('editable') ? 'text_field' : ROLE_MAP[r] ?? r.replace(/\s+/g, '_');

export interface A11yNode {
  element_id: string;
  parent_id: string | null;
  depth: number;
  role: string;
  native_role: string;
  name: string;
  value: string | null;
  description: string;
  bounds: { x: number; y: number; width: number; height: number } | null;
  states: string[];
  actions: string[];
  app?: string;
}

interface Snapshot { id: string; refs: Map<string, Ref>; created: number }

export interface TreeOptions { window?: string; max_depth?: number; max_nodes?: number; hidden?: boolean }
export interface FindOptions {
  role?: string;
  name?: string;
  name_contains?: string;
  name_empty?: boolean;
  description?: string;
  description_contains?: string;
  value_contains?: string;
  states?: string[];
  max_results?: number;
  window?: string;
}

export class A11y {
  private bus: MessageBus | null = null;
  private connecting: Promise<MessageBus> | null = null;
  private snapshots: Snapshot[] = [];
  private snapSeq = 0;
  private lastError: string | null = null;

  constructor(private mode: 'auto' | 'on' | 'off', private log: Logger, private desktop?: Desktop, private readonly checkSession?: () => Promise<void>) {}

  setDesktop(d: Desktop) { this.desktop = d; }

  private async busAddress(): Promise<string | null> {
    if (process.env.AT_SPI_BUS_ADDRESS) return process.env.AT_SPI_BUS_ADDRESS;
    // at-spi-bus-launcher publishes the address on the root window.
    const s = this.desktop?.x.session;
    if (s) {
      const p = await getProperty(s, s.root, 'AT_SPI_BUS').catch(() => null);
      if (p?.data?.length) return p.data.toString('utf8').replace(/\0+$/, '');
    }
    if (process.env.DBUS_SESSION_BUS_ADDRESS) {
      try {
        const sb = sessionBus({ busAddress: process.env.DBUS_SESSION_BUS_ADDRESS });
        try {
          // Connection failures are emitted as events, independently of the method reply.
          const failed = new Promise<never>((_, reject) => sb.on('error', reject));
          const reply = await withDeadline(Promise.race([failed, sb.call(new Message({
            destination: 'org.a11y.Bus', path: '/org/a11y/bus', interface: 'org.a11y.Bus', member: 'GetAddress',
          }))]), 'org.a11y.Bus.GetAddress');
          const address = reply?.body[0];
          return typeof address === 'string' ? address : null;
        } finally {
          sb.disconnect();
        }
      } catch { /* none */ }
    }
    return null;
  }

  private async connect(): Promise<MessageBus> {
    if (this.mode === 'off') throw unsupported('a11y', 'accessibility is disabled (OZWELL_COMPUTER_A11Y=off)');
    if (this.bus) return this.bus;
    if (!this.connecting) {
      const attempt: Promise<MessageBus> = this.busAddress().then(async addr => {
        if (!addr) throw unsupported('a11y', 'no AT-SPI bus found (AT_SPI_BUS root property or org.a11y.Bus); start at-spi2-core in the desktop session');
        if (this.connecting !== attempt) throw new Error('accessibility connection closed');
        const bus = sessionBus({ busAddress: addr });
        this.calls.set(bus, { inflight: 0, waiting: new Set() });
        let failure: Error | undefined;
        bus.on('error', (error: Error) => {
          failure = error;
          // A delayed error from a retired bus must not evict its replacement.
          if (this.bus !== bus) return;
          this.log.debug({ err: error.message }, 'a11y bus error');
          this.disconnect(bus);
        });
        try {
          await this.call(bus, 'org.a11y.atspi.Registry', '/org/a11y/atspi/accessible/root', 'org.a11y.atspi.Accessible', 'GetRoleName');
          if (failure) throw failure;
          if (this.connecting !== attempt) throw new Error('accessibility connection closed');
        } catch (error) {
          this.disconnect(bus);
          throw error;
        }
        this.bus = bus;
        this.lastError = null;
        return bus;
      }).catch((e) => {
        if (this.connecting === attempt) this.lastError = e.message;
        throw e instanceof ApiError ? e : unsupported('a11y', `cannot connect to the AT-SPI bus: ${e.message}`);
      }).finally(() => {
        if (this.connecting === attempt) this.connecting = null;
      });
      this.connecting = attempt;
    }
    return this.connecting;
  }

  async capability() {
    if (this.mode === 'off') return { available: false, limitation: 'disabled by OZWELL_COMPUTER_A11Y=off' };
    try {
      await this.connect();
      return { available: true, limitation: 'coverage depends on the toolkit; GTK/Qt/Firefox expose AT-SPI, xterm and plain X apps do not' };
    } catch (e) {
      return { available: false, limitation: (e as Error).message };
    }
  }

  // dbus-next does not settle pending calls on disconnect. A new connection
  // must not inherit the old connection's slots or queue.
  private calls = new WeakMap<MessageBus, BusCalls>();

  private async call(bus: MessageBus, dest: string, path: string, iface: string, member: string, signature?: string, body?: unknown[], kind: 'read' | 'write' = 'read'): Promise<any[]> {
    const pool = this.calls.get(bus);
    if (!pool) throw new ApiError('stale_snapshot', 'the AT-SPI bus changed; fetch the tree again');
    const method = `${iface}.${member}`;
    if (pool.inflight >= MAX_INFLIGHT) {
      let grant!: () => void;
      const slot = new Promise<void>(resolve => { grant = resolve; pool.waiting.add(grant); });
      try { await withDeadline(slot, method); }
      finally { pool.waiting.delete(grant); }
      if (this.calls.get(bus) !== pool) throw new ApiError('stale_snapshot', 'the AT-SPI bus changed; fetch the tree again');
    } else pool.inflight++;
    const release = () => {
      const next = pool.waiting.values().next().value;
      if (next) { pool.waiting.delete(next); next(); }
      else pool.inflight--;
    };
    let request: ReturnType<MessageBus['call']>;
    try {
      const msg = new Message({ destination: dest, path, interface: iface, member, ...(signature ? { signature, body } : {}) });
      if (kind === 'write') {
        // Reads and the slot queue may have outlived an unlocked session.
        if (this.checkSession) await this.checkSession();
        if (this.bus !== bus) throw new ApiError('stale_snapshot', 'the AT-SPI bus changed; fetch the tree again');
        markDesktopDispatch();
      }
      request = bus.call(msg);
    } catch (error) {
      release();
      throw error;
    }
    // A caller timing out does not cancel the provider's outstanding request.
    const reply = await withDeadline(request.finally(release), method);
    return reply?.body ?? [];
  }

  private async props(bus: MessageBus, ref: Ref, iface: string): Promise<Record<string, any>> {
    const [all] = await this.call(bus, ref[0], ref[1], 'org.freedesktop.DBus.Properties', 'GetAll', 's', [iface]);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(all ?? {})) out[k] = (v as any)?.value ?? v;
    return out;
  }

  /** Cheap per-node facts used for filtering: role, name, child count, states (2 calls). */
  private async light(bus: MessageBus, ref: Ref) {
    const A = 'org.a11y.atspi.Accessible';
    const [props, [roleName], [stateBits]] = await Promise.all([
      this.props(bus, ref, A),
      this.call(bus, ref[0], ref[1], A, 'GetRoleName'),
      this.call(bus, ref[0], ref[1], A, 'GetState'),
    ]);
    const states: string[] = [];
    (stateBits as number[] ?? []).forEach((word: number, wi: number) => {
      for (let b = 0; b < 32; b++) if (word & (1 << b)) { const n = STATES[wi * 32 + b]; if (n) states.push(n); }
    });
    return {
      native_role: String(roleName ?? ''), name: String(props.Name ?? ''), description: String(props.Description ?? ''),
      childCount: Number(props.ChildCount ?? 0), states,
    };
  }

  /** Bounds, actions and value, fetched only for nodes that are returned. */
  private async details(bus: MessageBus, ref: Ref, l: Awaited<ReturnType<A11y['light']>>) {
    const [ifaces] = await this.call(bus, ref[0], ref[1], 'org.a11y.atspi.Accessible', 'GetInterfaces').catch(() => [[]]);
    const ifs = new Set<string>(ifaces ?? []);
    const [bounds, actions, value] = await Promise.all([
      (async () => {
        if (!ifs.has('org.a11y.atspi.Component')) return null;
        try {
          const [ext] = await this.call(bus, ref[0], ref[1], 'org.a11y.atspi.Component', 'GetExtents', 'u', [0]);
          return ext ? { x: ext[0], y: ext[1], width: ext[2], height: ext[3] } : null;
        } catch { return null; }
      })(),
      (async () => {
        const out: string[] = [];
        if (ifs.has('org.a11y.atspi.Action')) {
          try {
            // GetName(i) is the untranslated action name. GetActions' tuple layout differs
            // between toolkits (Firefox puts the key binding where GTK puts the name).
            const n = Number((await this.props(bus, ref, 'org.a11y.atspi.Action')).NActions ?? 0);
            const names = await Promise.all(Array.from({ length: n }, (_, i) =>
              this.call(bus, ref[0], ref[1], 'org.a11y.atspi.Action', 'GetName', 'i', [i]).then(([x]) => String(x ?? ''))));
            out.push(...names);
          } catch { /* ignore */ }
        }
        if (ifs.has('org.a11y.atspi.EditableText')) out.push('set_value');
        if (ifs.has('org.a11y.atspi.Component')) out.push('focus');
        return out;
      })(),
      (async (): Promise<string | null> => {
        if (ifs.has('org.a11y.atspi.Value')) {
          try { return String((await this.props(bus, ref, 'org.a11y.atspi.Value')).CurrentValue); } catch { return null; }
        }
        if (ifs.has('org.a11y.atspi.Text') && (l.states.includes('editable') || l.native_role === 'entry')) {
          try { const [t] = await this.call(bus, ref[0], ref[1], 'org.a11y.atspi.Text', 'GetText', 'ii', [0, -1]); return t ?? null; } catch { return null; }
        }
        return null;
      })(),
    ]);
    return { bounds, actions, value, ifs };
  }

  private async describe(bus: MessageBus, ref: Ref) {
    const l = await this.light(bus, ref);
    return { ...l, ...(await this.details(bus, ref, l)) };
  }


  private async children(bus: MessageBus, ref: Ref): Promise<Ref[]> {
    const [kids] = await this.call(bus, ref[0], ref[1], 'org.a11y.atspi.Accessible', 'GetChildren');
    return (kids ?? []).map((k: any) => [k[0], k[1]] as Ref).filter((r: Ref) => r[1] !== '/org/a11y/atspi/null');
  }

  private async appPid(bus: MessageBus, name: string): Promise<number | null> {
    try {
      const [pid] = await this.call(bus, 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID', 's', [name]);
      return Number(pid);
    } catch { return null; }
  }

  /** Top-level roots to walk: all apps, or the frames that belong to one X window. */
  /** Roots to walk, each with the application name its nodes belong to ('' = use the root's own name). */
  private async roots(bus: MessageBus, window?: string): Promise<Array<{ ref: Ref; app: string }>> {
    const apps = await this.children(bus, ['org.a11y.atspi.Registry', '/org/a11y/atspi/accessible/root']);
    if (!window) return apps.map((ref) => ({ ref, app: '' }));
    if (!this.desktop) throw unsupported('a11y', 'window filter requires an X connection');
    const wm = this.desktop.ctl().windows;
    const info = await wm.info(await wm.resolve(parseWindowId(window)));
    const out: Array<{ ref: Ref; app: string }> = [];
    for (const app of apps) {
      if (info.pid !== null && (await this.appPid(bus, app[0])) !== info.pid) continue;
      const appName = String((await this.props(bus, app, 'org.a11y.atspi.Accessible').catch(() => ({} as any))).Name ?? '');
      const frames = await this.children(bus, app).catch(() => []);
      for (const f of frames) {
        const p = await this.props(bus, f, 'org.a11y.atspi.Accessible').catch(() => ({} as any));
        if (!info.title || String(p.Name ?? '') === info.title) out.push({ ref: f, app: appName });
      }
      if (out.length === 0 && info.pid !== null) out.push(...frames.map((ref) => ({ ref, app: appName })));
    }
    if (out.length === 0) throw new ApiError('target_unavailable', `no accessible objects found for window ${window}`);
    return out;
  }

  /**
   * Parallel pre-order walk. `want` decides which visited nodes get full details and are
   * returned; every visited node gets an element id so parent ids stay meaningful.
   */
  private async walk(
    opts: { window?: string; maxNodes: number; maxDepth: number; hidden?: boolean },
    want: (l: Awaited<ReturnType<A11y['light']>>) => boolean,
  ) {
    if (!Number.isInteger(opts.maxNodes) || opts.maxNodes < 1 || !Number.isInteger(opts.maxDepth) || opts.maxDepth < 0)
      throw new ApiError('invalid_request', 'max_nodes must be a positive integer and max_depth a nonnegative integer');
    const bus = await this.connect();
    type Visited = { ref: Ref; l: Awaited<ReturnType<A11y['light']>>; depth: number; app: string; parent: Visited | null };
    let remaining = opts.maxNodes;
    let truncated = false;
    // Reserve a whole batch before starting parallel reads. Hidden or vanished
    // objects still consume a probe, so a wide tree cannot bypass the budget.
    const reserve = <T>(items: T[]) => {
      const count = Math.min(items.length, remaining);
      remaining -= count;
      if (count < items.length) truncated = true;
      return items.slice(0, count);
    };
    const visit = async (ref: Ref, parent: Visited | null, depth: number, app: string): Promise<Visited[]> => {
      let l;
      try { l = await this.light(bus, ref); } catch { return []; }
      if (!opts.hidden && parent !== null && depth > 1 && !(l.states.includes('showing') || l.states.includes('visible'))) return [];
      const me: Visited = { ref, l, depth, app: app || l.name, parent };
      if (!remaining || depth >= opts.maxDepth) { if (l.childCount) truncated = true; return [me]; }
      if (l.childCount > 2000) { truncated = true; return [me]; }
      const kids = await this.children(bus, ref).catch(() => [] as Ref[]);
      const sub = await Promise.all(reserve(kids).map((k) => visit(k, me, depth + 1, me.app)));
      return [me, ...sub.flat()];
    };
    const roots = await this.roots(bus, opts.window);
    const all = (await Promise.all(reserve(roots).map((r) => visit(r.ref, null, 0, r.app)))).flat();

    const snap: Snapshot = { id: `s${++this.snapSeq}`, refs: new Map(), created: Date.now() };
    const ids = new Map<Visited, string>();
    all.forEach((v, i) => { const id = `${snap.id}.${i + 1}`; ids.set(v, id); snap.refs.set(id, v.ref); });
    const chosen = all.filter((v) => want(v.l));
    const nodes: A11yNode[] = await Promise.all(chosen.map(async (v) => {
      const d = await this.details(bus, v.ref, v.l).catch(() => ({ bounds: null, actions: [] as string[], value: null }));
      return {
        element_id: ids.get(v)!, parent_id: v.parent ? ids.get(v.parent)! : null, depth: v.depth,
        role: mapRole(v.l.native_role, v.l.states), native_role: v.l.native_role, name: v.l.name, value: d.value,
        description: v.l.description, bounds: d.bounds, states: v.l.states, actions: d.actions, app: v.app,
      };
    }));
    if (this.bus !== bus) throw new ApiError('target_unavailable', 'the AT-SPI bus disconnected during observation');
    this.snapshots.push(snap);
    while (this.snapshots.length > 8) this.snapshots.shift();
    return { snapshot_id: snap.id, truncated, nodes };
  }

  async tree(opts: TreeOptions = {}): Promise<{ snapshot_id: string; truncated: boolean; nodes: A11yNode[] }> {
    return withSpan('a11y.tree', { 'a11y.window': opts.window }, async (span) => {
      const r = await this.walk(
      { window: opts.window, maxNodes: Math.min(opts.max_nodes ?? 5000, 20000), maxDepth: opts.max_depth ?? 64, hidden: opts.hidden },
      () => true,
      );
      span?.set({ 'a11y.nodes': r.nodes.length, 'a11y.truncated': r.truncated });
      return r;
    });
  }

  find(o: FindOptions) {
    return withSpan('a11y.find', { 'a11y.window': o.window, 'a11y.role': o.role }, async (span) => {
      const r = await this.findUntraced(o);
      span?.set({ 'a11y.matches': r.total, 'a11y.truncated': r.truncated });
      return r;
    });
  }

  private async findUntraced(o: FindOptions) {
    const max = o.max_results ?? 50;
    const nc = o.name_contains?.toLowerCase();
    const dc = o.description_contains?.toLowerCase();
    const vc = o.value_contains?.toLowerCase();
    // Filter on the cheap facts during the walk; only matches get bounds/actions/value.
    const { snapshot_id, nodes, truncated } = await this.walk({ window: o.window, maxNodes: 20000, maxDepth: 64 }, (l) =>
      (!o.role || mapRole(l.native_role, l.states) === o.role || l.native_role === o.role) &&
      (!o.name || l.name === o.name) &&
      (!o.name_empty || l.name === '') &&
      (!nc || l.name.toLowerCase().includes(nc)) &&
      (!o.description || l.description === o.description) &&
      (!dc || l.description.toLowerCase().includes(dc)) &&
      (!o.states || o.states.every((st) => l.states.includes(st))),
    );
    const matches = vc ? nodes.filter((n) => (n.value ?? '').toLowerCase().includes(vc)) : nodes;
    return { snapshot_id, truncated, matches: matches.slice(0, max), total: matches.length };
  }

  act(snapshotId: string, elementId: string, action: string, value?: string) {
    return withSpan('a11y.act', { 'a11y.action': action }, () => this.actUntraced(snapshotId, elementId, action, value));
  }

  private async actUntraced(snapshotId: string, elementId: string, action: string, value?: string) {
    const bus = await this.connect();
    const snap = this.snapshots.find((s) => s.id === snapshotId);
    if (!snap) throw new ApiError('stale_snapshot', `snapshot ${snapshotId} expired; fetch the tree again`);
    const ref = snap.refs.get(elementId);
    if (!ref) throw new ApiError('target_unavailable', `element ${elementId} is not in snapshot ${snapshotId}`);
    let d;
    try { d = await this.describe(bus, ref); } catch { throw new ApiError('stale_snapshot', 'the element no longer exists'); }
    if (d.states.includes('defunct')) throw new ApiError('stale_snapshot', 'the element no longer exists');
    const mutate = (iface: string, member: string, signature?: string, body?: unknown[]) =>
      this.call(bus, ref[0], ref[1], iface, member, signature, body, 'write');
    switch (action) {
      case 'focus': {
        const [ok] = await mutate('org.a11y.atspi.Component', 'GrabFocus');
        return { ok: !!ok };
      }
      case 'set_value': {
        if (value === undefined) throw new ApiError('invalid_request', 'set_value requires value');
        if (d.ifs.has('org.a11y.atspi.EditableText')) {
          const [ok] = await mutate('org.a11y.atspi.EditableText', 'SetTextContents', 's', [value]);
          return { ok: !!ok };
        }
        if (d.ifs.has('org.a11y.atspi.Value')) {
          const n = Number(value);
          if (!Number.isFinite(n)) throw new ApiError('invalid_request', 'value must be numeric for this element');
          await mutate('org.freedesktop.DBus.Properties', 'Set', 'ssv', ['org.a11y.atspi.Value', 'CurrentValue', new Variant('d', n)]);
          return { ok: true };
        }
        throw unsupported('a11y', 'element does not support set_value');
      }
      default: {
        const names = d.actions.filter((a) => a !== 'focus' && a !== 'set_value');
        const lower = names.map((a) => a.toLowerCase());
        let idx = lower.indexOf(action.toLowerCase());
        if (idx < 0 && action === 'press') idx = lower.findIndex((a) => ['click', 'press', 'activate', 'toggle', 'jump'].includes(a));
        if (idx < 0) throw unsupported('a11y', `element does not support action "${action}" (available: ${d.actions.join(', ') || 'none'})`);
        const [ok] = await mutate('org.a11y.atspi.Action', 'DoAction', 'i', [idx]);
        return { ok: !!ok, action: names[idx] };
      }
    }
  }

  private disconnect(bus: MessageBus) {
    const pool = this.calls.get(bus);
    this.calls.delete(bus);
    // Wake waiters so they observe the retired bus before sending anything.
    if (pool) {
      for (const wake of pool.waiting) wake();
      pool.waiting.clear();
    }
    if (this.bus === bus) {
      this.bus = null;
      this.snapshots = [];
    }
    try { bus.disconnect(); } catch { /* ignore */ }
  }

  async close() {
    this.connecting = null;
    if (this.bus) this.disconnect(this.bus);
  }
}
