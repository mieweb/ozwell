import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { DeviceBroker } from '../../src/device/broker.js';
import type { DesktopLease, DeviceRequest } from '../../src/device/protocol.js';
import { createNebRuntime } from '../../src/device/runtime.js';
import type { AppContext } from '../../src/server.js';

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'neb-viewer-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

const acquire = (broker: DeviceBroker, owner = 'tab-a') => broker.handle({
  type: 'request', id: 'acquire-' + owner, action: 'acquire', caller_id: owner, ttl_ms: 60_000,
}, unexpected) as Promise<DesktopLease>;
const identity = (lease: DesktopLease) => ({ caller_id: lease.owner, lease_id: lease.id, fence: lease.fence });
const release = (broker: DeviceBroker, lease: DesktopLease) => broker.handle({
  type: 'request', action: 'release', id: 'release-' + lease.id, ...identity(lease),
}, unexpected);
function viewer(lease: DesktopLease, sequence: number, name = 'screenshot'): Extract<DeviceRequest, { action: 'viewer' }> {
  return { type: 'request', id: 'frame-' + sequence, action: 'viewer', sequence, ...identity(lease), name, arguments: {} };
}
async function unexpected(): Promise<never> { throw new Error('Unexpected tool dispatch'); }

async function startCapture(broker: DeviceBroker, lease: DesktopLease) {
  let finish!: (frame: object) => void;
  const frame = broker.handle(viewer(lease, 1), () => new Promise<object>(resolve => { finish = resolve; }));
  await vi.waitFor(() => expect(finish).toBeDefined());
  return { frame, finish };
}

async function fixture() {
  const path = join(directory, 'lease.json');
  const policy = { control: true, shared: true, locked: false };
  const broker = new DeviceBroker(path, async () => { if (policy.locked) throw new Error('Locked'); },
    () => true, () => true, () => policy.shared, undefined, undefined, () => ({ control: policy.control }));
  await broker.start();
  const lease = await acquire(broker);
  const execute = vi.fn(async (_name: string, _args: object, _caller: string) => ({ ok: true }));
  return { broker, path, policy, lease, execute };
}

describe('device viewer relay', () => {
  it('requires an opted-in runtime, exact current lease and a narrowly scoped tool', async () => {
    const legacy = new DeviceBroker(join(directory, 'legacy.json'), async () => {}, () => true);
    await legacy.start();
    await expect(legacy.handle(viewer(await acquire(legacy), 1), unexpected)).rejects.toMatchObject({ reason: 'permission_denied' });

    const { broker, lease, execute, policy } = await fixture();
    for (const override of [{ caller_id: 'other' }, { lease_id: 'bad' }, { fence: lease.fence + 1 }]) {
      await expect(broker.handle({ ...viewer(lease, 1), ...override }, execute)).rejects.toMatchObject({ reason: 'permission_denied' });
    }
    for (const name of ['run_command', 'read_file', 'get_clipboard', 'list_windows', 'get_ui_tree', 'drag', 'get_session', 'launch_app']) {
      await expect(broker.handle(viewer(lease, 1, name), execute)).rejects.toMatchObject({ reason: 'permission_denied' });
    }
    policy.shared = false;
    await expect(broker.handle(viewer(lease, 1), execute)).rejects.toMatchObject({ reason: 'permission_denied' });
    policy.shared = true;
    policy.control = false;
    await expect(broker.handle(viewer(lease, 2, 'click'), execute)).rejects.toMatchObject({ reason: 'permission_denied' });
    policy.locked = true;
    await expect(broker.handle(viewer(lease, 3), execute)).rejects.toThrow('Locked');
    expect(execute).not.toHaveBeenCalled();
    policy.locked = false;
    await expect(broker.handle(viewer(lease, 4), execute)).resolves.toEqual({ ok: true });
    expect(broker.coordination().completion_unknown).toBe(false);
  });

  it('keeps a single high-water mark through renewals and resets it on handoff', async () => {
    const { broker, lease, execute } = await fixture();
    for (const n of [-1, 0, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(broker.handle(viewer(lease, n), execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    }
    const click = viewer(lease, 4, 'click');
    const first = broker.handle(click, execute);
    await expect(broker.handle(click, execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    await first;
    await broker.handle({ type: 'request', action: 'renew', id: 'renew', ttl_ms: 60_000, ...identity(lease) }, unexpected);
    await expect(broker.handle({ ...click, id: 'new-id' }, execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    await expect(broker.handle(viewer(lease, 3), execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    await release(broker, lease);
    const next = await acquire(broker, 'tab-b');
    await expect(broker.handle(viewer(lease, 5), execute)).rejects.toMatchObject({ reason: 'permission_denied' });
    await broker.handle(viewer(next, 1), execute);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0][2]).toEqual(execute.mock.calls[1][2]);
  });

  it('renews a view-only lease past the receipt limit with one sequence for frames and renewals', async () => {
    const { broker, lease, policy, execute } = await fixture();
    policy.control = false;
    const renew = { type: 'request', action: 'renew', ttl_ms: 60_000, ...identity(lease) } as const;
    await broker.handle(viewer(lease, 1), execute);
    await expect(broker.handle({ ...renew, id: 'stale', sequence: 1 }, unexpected)).rejects.toMatchObject({ reason: 'invalid_request' });
    await expect(broker.handle({ ...renew, id: 'wrong', sequence: 5000, caller_id: 'other' }, unexpected)).rejects.toMatchObject({ reason: 'permission_denied' });
    for (let n = 2; n <= 2050; ++n) await broker.handle({ ...renew, id: 'renew-' + n, sequence: n }, unexpected);
    await expect(broker.handle(viewer(lease, 2050), execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    await broker.handle(viewer(lease, 2051), execute);
    policy.shared = false;
    await expect(broker.handle({ ...renew, id: 'unshared', sequence: 2052 }, unexpected)).rejects.toMatchObject({ reason: 'permission_denied' });
    policy.shared = true;
    const ordinary = { ...renew, id: 'regular' };
    await broker.handle(ordinary, unexpected);
    await expect(broker.handle({ ...ordinary, ttl_ms: 2000 }, unexpected)).rejects.toThrow('Request ID was already used');
    await release(broker, lease);
  });

  it('can stream past the receipt limit without rewriting the ledger or caching input results', async () => {
    const { broker, path, lease, execute } = await fixture();
    await broker.handle(viewer(lease, 1, 'press_key'), execute);
    await rename(path, path + '.saved');
    for (let n = 2; n <= 2050; ++n) await broker.handle(viewer(lease, n), execute);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    // The viewer did not consume the regular call's receipt slot for this ID.
    const call = { type: 'request', id: 'frame-1', action: 'call', name: 'get_session', arguments: {}, caller_id: 'agent' } as const;
    await broker.handle(call, execute);
    await broker.handle(call, execute);
    expect(execute).toHaveBeenCalledTimes(2051);
  });

  it('holds admission while capturing and discards a frame if the session locks', async () => {
    const { broker, lease, policy } = await fixture();
    const { frame, finish } = await startCapture(broker, lease);
    await expect(release(broker, lease)).rejects.toThrow('still in flight');
    await expect(broker.handle(viewer(lease, 2, 'click'), unexpected)).rejects.toMatchObject({ reason: 'rate_limited' });
    policy.locked = true;
    finish({ content: [{ type: 'image', data: 'private image' }] });
    await expect(frame).rejects.toThrow('Locked');
    expect(broker.coordination().completion_unknown).toBe(false);
  });

  it('excludes an interrupted frame from the crash ledger and rejects the old connection', async () => {
    const { broker, lease, path } = await fixture();
    const { frame, finish } = await startCapture(broker, lease);
    await broker.disconnect();
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ pending: [], uncertain: false });
    await expect(acquire(broker, 'b')).rejects.toThrow('already reserved');
    await expect(broker.withLocalControl(unexpected)).rejects.toMatchObject({ reason: 'permission_denied' });
    finish({});
    await expect(frame).rejects.toMatchObject({ reason: 'permission_denied' });
    expect((await acquire(broker, 'c')).owner).toBe('c');
  });

  it.each(['error result', 'exception'])('persists uncertain input after an admitted %s', async kind => {
    const { broker, lease, path } = await fixture();
    const request = viewer(lease, 1, 'type_text');
    request.arguments = { text: 'confidential' };
    const operation = broker.handle(request, async () => {
      const during = await readFile(path, 'utf8');
      expect(JSON.parse(during).pending).toEqual([request.id]);
      expect(during).not.toContain('confidential');
      if (kind === 'exception') throw new Error('Connection lost');
      return { isError: true };
    });
    if (kind === 'exception') await expect(operation).rejects.toThrow('Connection lost');
    else await expect(operation).resolves.toEqual({ isError: true });
    await expect(broker.handle(viewer(lease, 2), unexpected)).rejects.toThrow('reconciliation');
    const restarted = new DeviceBroker(path, async () => {}, () => true);
    await restarted.start();
    expect(restarted.coordination().completion_unknown).toBe(true);
    await expect(acquire(restarted, 'other')).rejects.toThrow('reconciliation');
    await expect(restarted.withLocalControl(unexpected)).rejects.toThrow('reconciliation');
  });

  it('advertises the live Neb input policy and enforces it before executing viewer calls', async () => {
    const config = { ...defaults('neb'), exec: false, sharedAssets: ['desktop' as const] };
    const input = { available: true };
    const emergency = { assertSafe: vi.fn() };
    const desktop = {
      kind: 'macos', displayName: 'test', sessionStatus: async () => ({ state: 'available', session_id: 'fixture', session_generation: '1' }),
      status: vi.fn(() => ({ display: { connected: true }, features: { input } })),
    };
    const runtime = createNebRuntime({ config, desktop, version: 'test', emergency, log: { info: vi.fn() } } as unknown as AppContext, join(directory, 'test'));
    try {
      await runtime.broker.start();
      const lease = await acquire(runtime.broker);
      expect((await runtime.status()).viewer).toEqual({ control: true });
      config.viewOnly = true;
      expect((await runtime.status()).viewer).toEqual({ control: false });
      await expect(runtime.broker.handle(viewer(lease, 1, 'move'), unexpected)).rejects.toMatchObject({ reason: 'permission_denied' });
      config.viewOnly = false;
      input.available = false;
      expect((await runtime.status()).viewer).toEqual({ control: false });
      await expect(runtime.broker.handle(viewer(lease, 2, 'type_text'), unexpected)).rejects.toMatchObject({ reason: 'permission_denied' });
      emergency.assertSafe.mockImplementationOnce(() => { throw new Error('EMP'); });
      await expect(runtime.broker.handle(viewer(lease, 3), unexpected)).rejects.toThrow('EMP');
      config.sharedAssets = [];
      desktop.status.mockClear();
      expect((await runtime.status()).viewer).toBeUndefined();
      expect(desktop.status).not.toHaveBeenCalled();
    } finally { await runtime.close?.(); }
  });
});
