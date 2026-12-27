import { EventEmitter } from 'node:events';
import { sessionBus, type Message, type MessageBus } from '@jellybrick/dbus-next';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A11y } from '../../src/a11y/atspi.js';
import { trackDesktopDispatch } from '../../src/device/dispatch.js';
import { ApiError } from '../../src/errors.js';

vi.mock('@jellybrick/dbus-next', async importOriginal => ({
  ...await importOriginal<typeof import('@jellybrick/dbus-next')>(),
  sessionBus: vi.fn(),
}));

const adapters: A11y[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map(adapter => adapter.close()));
  vi.mocked(sessionBus).mockReset();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function fakeBus(numeric = false) {
  const writes: string[] = [];
  const bus = Object.assign(new EventEmitter(), {
    writes,
    disconnect: vi.fn(),
    call: vi.fn(async (msg: Message): Promise<{ body: unknown[] }> => {
      switch (msg.member) {
        case 'GetChildren': return { body: [[[':1.42', '/org/fixture/widget']]] };
        case 'GetRoleName': return { body: ['push button'] };
        case 'GetState': return { body: [[]] };
        case 'GetAll': return { body: [{ Name: 'Fixture', ChildCount: 0, NActions: 1, CurrentValue: 1 }] };
        case 'GetInterfaces': return { body: [[
          'org.a11y.atspi.Component', 'org.a11y.atspi.Action',
          numeric ? 'org.a11y.atspi.Value' : 'org.a11y.atspi.EditableText',
        ]] };
        case 'GetExtents': return { body: [[0, 0, 40, 20]] };
        case 'GetName': return { body: ['click'] };
        case 'GrabFocus': case 'SetTextContents': case 'Set': case 'DoAction':
          writes.push(msg.member);
          return { body: [true] };
        default: throw new Error(`Unexpected AT-SPI call: ${msg.member}`);
      }
    }),
  });
  vi.mocked(sessionBus).mockReturnValueOnce(bus as unknown as MessageBus);
  return bus;
}

function fixture(guard?: () => Promise<void>, numeric = false) {
  vi.stubEnv('AT_SPI_BUS_ADDRESS', 'unix:path=/fake/at-spi');
  const a11y = new A11y('auto', pino({ enabled: false }), undefined, guard);
  adapters.push(a11y);
  return { a11y, bus: fakeBus(numeric) };
}

describe('AT-SPI traversal limits', () => {
  it.each([
    { roots: 3, children: 0, max: 1, count: 1, truncated: true },
    { roots: 1, children: 5, max: 3, count: 3, truncated: true },
    { roots: 2, children: 4, max: 5, count: 5, truncated: true },
    { roots: 1, children: 2, max: 3, count: 3, truncated: false },
  ])('bounds concurrent child and root lookups for %j', async ({ roots, children, max, count, truncated }) => {
    const { a11y, bus } = fixture();
    const send = bus.call.getMockImplementation()!;
    bus.call.mockImplementation(async msg => {
      const registry = msg.path === '/org/a11y/atspi/accessible/root';
      const n = registry ? roots : /^\/app\d+$/.test(msg.path!) ? children : 0;
      if (msg.member === 'GetChildren') {
        const path = registry ? '/app' : msg.path + '/child';
        return { body: [Array.from({ length: n }, (_, i) => [':1.42', path + i])] };
      }
      if (msg.member === 'GetAll') return { body: [{ Name: msg.path, ChildCount: n }] };
      return send(msg);
    });
    const result = await a11y.tree({ max_nodes: max, max_depth: 1 });
    expect(result.nodes).toHaveLength(count);
    expect(result.truncated).toBe(truncated);
    for (const member of ['GetState', 'GetInterfaces'])
      expect(bus.call.mock.calls.filter(([msg]) => msg.member === member)).toHaveLength(count);
    const ids = new Set(result.nodes.map(node => node.element_id));
    for (const node of result.nodes) if (node.parent_id) expect(ids.has(node.parent_id)).toBe(true);
  });
});

describe('AT-SPI action dispatch', () => {
  it.each([
    ['focus', 'GrabFocus'], ['set_value', 'SetTextContents'], ['set_value', 'Set'], ['press', 'DoAction'],
  ])('blocks %s (%s) after locking during element reads', async (action, member) => {
    let locked = false;
    const guard = vi.fn(async () => { if (locked) throw new ApiError('permission_denied', 'locked'); });
    const { a11y, bus } = fixture(guard, member === 'Set');
    const tree = await a11y.tree({ max_depth: 0 });
    const send = bus.call.getMockImplementation()!;
    bus.call.mockImplementation(async msg => {
      const reply = await send(msg);
      if (msg.member === 'GetInterfaces') locked = true;
      return reply;
    });
    const act = () => a11y.act(tree.snapshot_id, tree.nodes[0].element_id, action, '5');
    const state = { dispatched: false };
    await expect(trackDesktopDispatch(state, act)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(state.dispatched).toBe(false);
    expect(guard).toHaveBeenCalledOnce();
    expect(bus.writes).toEqual([]);
    bus.call.mockImplementation(send);
    locked = false;
    await expect(trackDesktopDispatch(state, act)).resolves.toMatchObject({ ok: true });
    expect(state.dispatched).toBe(true);
    expect(bus.writes).toEqual([member]);
  });

  it('checks the session only after the queued mutation gets its D-Bus slot', async () => {
    vi.useFakeTimers();
    let locked = false;
    const guard = vi.fn(async () => { if (locked) throw new ApiError('permission_denied', 'locked'); });
    const { a11y, bus } = fixture(guard);
    const tree = await a11y.tree({ max_depth: 0 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const readers: Promise<unknown>[] = [];
    let waiting = 0;
    const send = bus.call.getMockImplementation()!;
    bus.call.mockImplementation(async msg => {
      if (msg.member === 'GetName') {
        // Fill the 24 slots as the final action-name lookup completes.
        for (let i = 0; i < 24; i++) readers.push(a11y.tree());
      } else if (msg.member === 'GetChildren') {
        waiting++;
        await gate;
        return { body: [[]] };
      }
      return send(msg);
    });
    const action = a11y.act(tree.snapshot_id, tree.nodes[0].element_id, 'press');
    const rejected = expect(action).rejects.toMatchObject({ reason: 'permission_denied' });
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting).toBe(24);
    expect(guard).not.toHaveBeenCalled();
    locked = true;
    release();
    await Promise.all([rejected, ...readers]);
    expect(guard).toHaveBeenCalledOnce();
    expect(bus.writes).toEqual([]);
  });

  it('keeps a virtual desktop usable without a host-session guard', async () => {
    const { a11y, bus } = fixture();
    const tree = await a11y.tree({ max_depth: 0 });
    await a11y.act(tree.snapshot_id, tree.nodes[0].element_id, 'press');
    expect(bus.writes).toEqual(['DoAction']);
  });
});

describe('AT-SPI bus lifecycle', () => {
  it('bounds a silent session-bus address lookup and allows a later connection', async () => {
    vi.useFakeTimers();
    const { a11y, bus } = fixture();
    vi.stubEnv('AT_SPI_BUS_ADDRESS', undefined);
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/fake/session');
    bus.call.mockImplementationOnce(() => new Promise(() => {}));
    const lookup = a11y.capability();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(lookup).resolves.toMatchObject({ available: false });
    expect(bus.call).toHaveBeenCalledWith(expect.objectContaining({ member: 'GetAddress' }));
    expect(bus.disconnect).toHaveBeenCalledOnce();
    vi.stubEnv('AT_SPI_BUS_ADDRESS', 'unix:path=/fake/restored');
    fakeBus();
    await expect(a11y.capability()).resolves.toMatchObject({ available: true });
  });

  it('keeps timed-out calls counted until their replies arrive and drops expired waiters', async () => {
    vi.useFakeTimers();
    const { a11y, bus } = fixture();
    await a11y.capability();
    const replies: Array<(error?: Error) => void> = [];
    bus.call.mockImplementation(() => new Promise((resolve, reject) => {
      replies.push(error => error ? reject(error) : resolve({ body: [[]] }));
    }));
    const first = Promise.allSettled(Array.from({ length: 24 }, () => a11y.tree()));
    await vi.advanceTimersByTimeAsync(1000);
    expect(replies).toHaveLength(24);
    const queued = Promise.allSettled([a11y.tree(), a11y.tree()]);
    await vi.advanceTimersByTimeAsync(4000);
    expect((await first).every(result => result.status === 'rejected')).toBe(true);
    expect(replies).toHaveLength(24);
    replies[0](new Error('late provider failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(25);
    replies[24]();
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(26);
    replies[25]();
    expect((await queued).every(result => result.status === 'fulfilled')).toBe(true);

    const saturated = Promise.allSettled([a11y.tree(), a11y.tree()]);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await saturated).every(result => result.status === 'rejected')).toBe(true);
    expect(replies).toHaveLength(27);
    for (const finish of replies) finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(27);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a disconnected saturated provider cannot block or dispatch into the replacement connection', async () => {
    vi.useFakeTimers();
    const { a11y, bus } = fixture();
    await a11y.capability();
    const replacement = fakeBus();
    bus.call.mockClear().mockImplementation(() => new Promise(() => {}));
    const old = Promise.allSettled(Array.from({ length: 25 }, () => a11y.tree()));
    await vi.advanceTimersByTimeAsync(0);
    expect(bus.call).toHaveBeenCalledTimes(24);
    bus.emit('error', new Error('connection lost'));
    const next = a11y.capability();
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.call).toHaveBeenCalledOnce();
    await expect(next).resolves.toMatchObject({ available: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await old).every(result => result.status === 'rejected')).toBe(true);
    expect(bus.call).toHaveBeenCalledTimes(24);
  });

  it('shares each initialization, reconnects after an error, and ignores late errors on the old bus', async () => {
    const { a11y, bus } = fixture();
    const replacement = fakeBus();
    await Promise.all([a11y.capability(), a11y.capability()]);
    const tree = await a11y.tree({ max_depth: 0 });
    expect(sessionBus).toHaveBeenCalledOnce();
    bus.emit('error', new Error('connection lost'));
    expect(bus.disconnect).toHaveBeenCalledOnce();
    const statuses = await Promise.all([a11y.capability(), a11y.capability()]);
    expect(statuses.map(s => s.available)).toEqual([true, true]);
    expect(replacement.call).toHaveBeenCalledOnce();
    bus.emit('error', new Error('late event'));
    await expect(a11y.capability()).resolves.toMatchObject({ available: true });
    expect(sessionBus).toHaveBeenCalledTimes(2);
    expect(replacement.disconnect).not.toHaveBeenCalled();
    await expect(a11y.act(tree.snapshot_id, tree.nodes[0].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(replacement.writes).toEqual([]);
  });

  it.each(['rejection', 'error event'])('retries after a handshake %s without keeping the failed bus', async failure => {
    const { a11y, bus } = fixture();
    const replacement = fakeBus();
    bus.call.mockImplementationOnce(async () => {
      if (failure === 'rejection') throw new Error('handshake failed');
      bus.emit('error', new Error('connection lost'));
      return { body: ['desktop frame'] };
    });
    await expect(a11y.capability()).resolves.toMatchObject({ available: false });
    expect(bus.disconnect).toHaveBeenCalledOnce();
    await expect(a11y.capability()).resolves.toMatchObject({ available: true });
    expect(replacement.call).toHaveBeenCalledOnce();
  });

  it('cannot publish a late handshake after close and reconnection', async () => {
    vi.useFakeTimers();
    const { a11y, bus } = fixture();
    const replacement = fakeBus();
    let finish!: () => void;
    bus.call.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { body: ['desktop frame'] };
    });
    const initial = a11y.capability();
    await vi.advanceTimersByTimeAsync(0);
    expect(bus.call).toHaveBeenCalledOnce();
    await a11y.close();
    await expect(a11y.capability()).resolves.toMatchObject({ available: true });
    finish();
    await expect(initial).resolves.toMatchObject({ available: false });
    expect(bus.disconnect).toHaveBeenCalledOnce();
    await a11y.tree({ max_depth: 0 });
    expect(replacement.call).toHaveBeenCalledWith(expect.objectContaining({ member: 'GetChildren' }));
  });

  it('discards a tree that completed on a disconnected bus', async () => {
    const { a11y, bus } = fixture();
    const send = bus.call.getMockImplementation()!;
    bus.call.mockImplementation(async msg => {
      if (msg.member === 'GetName') bus.emit('error', new Error('connection lost'));
      return send(msg);
    });
    await expect(a11y.tree({ max_depth: 0 })).rejects.toMatchObject({ reason: 'target_unavailable' });
  });

  it('does not dispatch on a retired bus if the connection fails during the final session check', async () => {
    const { a11y, bus } = fixture(async () => { bus.emit('error', new Error('connection lost')); });
    const tree = await a11y.tree({ max_depth: 0 });
    await expect(a11y.act(tree.snapshot_id, tree.nodes[0].element_id, 'focus')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(bus.writes).toEqual([]);
  });
});
