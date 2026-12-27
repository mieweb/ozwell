import { EventEmitter } from 'node:events';
import { sessionBus, type Message, type MessageBus } from '@jellybrick/dbus-next';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A11y } from '../../src/a11y/atspi.js';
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
    await expect(act()).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(guard).toHaveBeenCalledOnce();
    expect(bus.writes).toEqual([]);
    bus.call.mockImplementation(send);
    locked = false;
    await expect(act()).resolves.toMatchObject({ ok: true });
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
