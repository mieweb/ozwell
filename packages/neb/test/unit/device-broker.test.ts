import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceBroker } from '../../src/device/broker.js';
import { markDesktopDispatch } from '../../src/device/dispatch.js';
import { MAX_FRAME_BYTES, type DesktopLease, type DeviceRequest } from '../../src/device/protocol.js';
import { reconcileDevice } from '../../src/device/reconcile.js';
import { desktopSession, requireDesktop, sessionInfo } from '../../src/device/session-info.js';
import { defaults } from '../../src/config.js';
import { allowsTool } from '../../src/neb/assets.js';

const directories: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function fixture(available = async () => {}, shell = true, files = shell, permitted: (name: string) => boolean = () => true, limits?: { count: number; bytes: number }) {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-broker-')); directories.push(dir);
  const path = join(dir, 'lease.json');
  const broker = new DeviceBroker(path, available, () => shell, () => files, permitted, undefined, limits); await broker.start();
  const execute = vi.fn(async () => ({ ok: true }));
  const send = (request: Omit<DeviceRequest, 'type'>) => broker.handle({ type: 'request', ...request } as DeviceRequest, execute);
  const acquire = (owner: string, id = owner) => send({ id, action: 'acquire', caller_id: owner, ttl_ms: 1000 } as any) as Promise<DesktopLease>;
  return { path, broker, execute, send, acquire };
}

describe('local device resource broker', () => {
  it('rejects an old acquisition after disconnect during the availability probe', async () => {
    let resume!: () => void;
    const available = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const f = await fixture(available);
    const pending = f.acquire('old', 'same-request');
    expect(available).toHaveBeenCalledOnce();
    await f.broker.disconnect();
    const ledger = await readFile(f.path, 'utf8');
    resume();
    await expect(pending).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(f.broker.current()).toBeNull();
    expect(await readFile(f.path, 'utf8')).toBe(ledger);
    const next = await f.acquire('new', 'same-request');
    expect(next.owner).toBe('new');
    expect(next.fence).toBe(JSON.parse(ledger).fence + 1);
  });

  it('never returns a replacement lease to an acquisition still committing its fence', async () => {
    const f = await fixture();
    const pending = f.acquire('old');
    // The fixture's immediate probe has resolved, but the filesystem write is still pending.
    await Promise.resolve();
    expect(f.broker.current()?.owner).toBe('old');
    const disconnected = f.broker.disconnect();
    const replacement = f.acquire('new');
    await expect(pending).rejects.toMatchObject({ reason: 'permission_denied' });
    await disconnected;
    const next = await replacement;
    expect(next.owner).toBe('new');
    expect(f.broker.current()).toEqual(next);
  });

  it('keeps a replacement lease when an old renewal finishes probing', async () => {
    const available = vi.fn(async () => {});
    const f = await fixture(available);
    const old = await f.acquire('caller');
    let resume!: () => void;
    available.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const pending = f.broker.handle({
      type: 'request', id: 'renew', action: 'renew', caller_id: old.owner, lease_id: old.id, fence: old.fence, ttl_ms: 60_000,
    }, f.execute);
    await f.broker.disconnect();
    const next = await f.acquire('caller');
    resume();
    await expect(pending).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(f.broker.current()).toEqual(next);
  });

  it('serializes competing callers and rejects stale owners after handoff', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.acquire('a'), f.acquire('b')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const first = (results[0] as PromiseFulfilledResult<DesktopLease>).value;
    await expect(f.send({ id: 'wrong', action: 'call', caller_id: 'b', name: 'click', arguments: {}, lease_id: first.id, fence: first.fence } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    await f.send({ id: 'release', action: 'release', caller_id: 'a', lease_id: first.id, fence: first.fence } as any);
    const next = await f.acquire('b', 'new-acquire');
    expect(next.fence).toBeGreaterThan(first.fence);
    await expect(f.send({ id: 'old', action: 'call', caller_id: 'a', name: 'click', arguments: {}, lease_id: first.id, fence: first.fence } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('reserves immediately and journals local work before dispatch until the last overlapping call finishes', async () => {
    const f = await fixture();
    const pending = async () => JSON.parse(await readFile(f.path, 'utf8')).pending;
    let finish!: () => void, started!: (entries: string[]) => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const admitted = new Promise<string[]>(resolve => { started = resolve; });
    const work = f.broker.withLocalControl(async () => {
      started(await pending());
      await gate;
    });
    await expect(f.acquire('a')).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(await admitted).toHaveLength(1);
    await f.broker.withLocalControl(async () => { expect(await pending()).toHaveLength(1); });
    await f.broker.disconnect();
    expect(await pending()).toHaveLength(1);
    await expect(f.acquire('b')).rejects.toMatchObject({ reason: 'permission_denied' });
    finish();
    await work;
    expect(await pending()).toEqual([]);
    await f.acquire('a', 'retry');
    await expect(f.broker.withLocalControl(async () => true)).rejects.toMatchObject({ reason: 'permission_denied' });
  });

  it('isolates dispatch evidence across overlapping local calls and persists uncertainty before the last call returns', async () => {
    const f = await fixture();
    let started!: () => void, finish!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const first = f.broker.withLocalControl(async () => {
      markDesktopDispatch();
      started();
      await gate;
      return { ok: true };
    });
    await pending;
    try {
      // Neither a read failure nor a rejected preflight dispatched anything,
      // even though the still-running first callback has already sent input.
      await expect(f.broker.withLocalControl(async () => { throw new Error('read failed'); })).rejects.toThrow('read failed');
      await f.broker.withLocalControl(async () => ({ isError: true }));
      expect(f.broker.coordination().completion_unknown).toBe(false);
      const error = { isError: true, content: [] };
      const result = await f.broker.withLocalControl(async () => {
        await Promise.resolve();
        markDesktopDispatch();
        return error;
      });
      expect(result).toBe(error);
      expect(JSON.parse(await readFile(f.path, 'utf8'))).toMatchObject({ pending: ['local'], uncertain: true });
      await expect(f.broker.withLocalControl(f.execute)).rejects.toThrow('reconciliation');
    } finally { finish(); await first; }
    expect(JSON.parse(await readFile(f.path, 'utf8'))).toMatchObject({ pending: [], uncertain: true });
    await expect(f.acquire('b')).rejects.toThrow('reconciliation');
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('clears a successful local mutation and preserves a thrown error after dispatch', async () => {
    const f = await fixture();
    await f.broker.withLocalControl(async () => { markDesktopDispatch(); });
    expect(f.broker.coordination().completion_unknown).toBe(false);
    const failure = new Error('acknowledgement lost');
    await expect(f.broker.withLocalControl(async () => {
      markDesktopDispatch();
      throw failure;
    })).rejects.toBe(failure);
    expect(JSON.parse(await readFile(f.path, 'utf8'))).toMatchObject({ pending: [], uncertain: true });
    const restarted = new DeviceBroker(f.path, async () => {}, () => true);
    await restarted.start();
    await expect(restarted.withLocalControl(f.execute)).rejects.toThrow('reconciliation');
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('requires reconciliation on a local-only restart after an interrupted callback', async () => {
    const f = await fixture();
    // Copy the on-disk state during the callback to model an abrupt exit without
    // having two brokers concurrently modify the same file.
    const state = f.path + '.local';
    const ledger = state + '.lease.json';
    await f.broker.withLocalControl(async () => writeFile(ledger, await readFile(f.path)));
    const afterCrash = new DeviceBroker(ledger, async () => {}, () => true);
    await afterCrash.start();
    expect(afterCrash.coordination().completion_unknown).toBe(true);
    await expect(afterCrash.withLocalControl(f.execute)).rejects.toThrow('reconciliation');
    await expect(afterCrash.handle({ type: 'request', id: 'new', action: 'acquire', caller_id: 'remote', ttl_ms: 1000 }, f.execute))
      .rejects.toThrow('reconciliation');
    expect(f.execute).not.toHaveBeenCalled();
    await afterCrash.stop();
    await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' });
    await reconcileDevice(state, true);
    const recovered = new DeviceBroker(ledger, async () => {}, () => true);
    await recovered.start();
    await expect(recovered.withLocalControl(f.execute)).resolves.toEqual({ ok: true });
    await recovered.stop();
    await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('clears the local marker on callback rejection but never dispatches if journaling fails', async () => {
    const f = await fixture();
    await expect(f.broker.withLocalControl(async () => { throw new Error('invalid request'); })).rejects.toThrow('invalid request');
    expect(JSON.parse(await readFile(f.path, 'utf8')).pending).toEqual([]);
    // Make atomic replacement fail after the private staging file was written.
    await unlink(f.path);
    await mkdir(f.path);
    await expect(f.broker.withLocalControl(f.execute)).rejects.toThrow();
    expect(f.execute).not.toHaveBeenCalled();
    expect(await readdir(dirname(f.path))).toEqual(['lease.json']);
  });

  it('does not dispatch when shutdown starts during the local admission write', async () => {
    const f = await fixture();
    const work = f.broker.withLocalControl(f.execute);
    const stopping = f.broker.stop();
    await expect(work).rejects.toMatchObject({ reason: 'permission_denied' });
    await stopping;
    expect(f.execute).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(f.path, 'utf8')).pending).toEqual([]);
  });

  it('allows enabled user shell while desktop is locked and denies unknown tools', async () => {
    const f = await fixture(async () => { throw new Error('locked'); });
    await expect(f.acquire('a')).rejects.toThrow('locked');
    await expect(f.send({ id: 'shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: { command: 'whoami' } } as any)).resolves.toEqual({ ok: true });
    await expect(f.send({ id: 'unknown', action: 'call', caller_id: 'a', name: 'new_unreviewed_tool', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    const disabled = await fixture(async () => {}, false);
    await expect(disabled.send({ id: 'no-shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
  });

  it('enforces shell-only and files-only sharing independently without probing a desktop', async () => {
    const available = vi.fn(async () => { throw new Error('Unshared desktop must not be probed'); });
    const shellConfig = { ...defaults(), service: 'neb' as const, sharedAssets: ['shell' as const], exec: true };
    const shell = await fixture(available, true, false, name => allowsTool(shellConfig, name));
    await expect(shell.send({ id: 'shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).resolves.toEqual({ ok: true });
    await expect(shell.send({ id: 'files', action: 'call', caller_id: 'a', name: 'read_file', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    await expect(shell.acquire('a', 'desktop')).rejects.toMatchObject({ reason: 'permission_denied' });

    const filesConfig = { ...shellConfig, sharedAssets: ['files' as const] };
    const files = await fixture(available, false, true, name => allowsTool(filesConfig, name));
    await expect(files.send({ id: 'read', action: 'call', caller_id: 'a', name: 'read_file', arguments: {} } as any)).resolves.toEqual({ ok: true });
    await expect(files.send({ id: 'write', action: 'call', caller_id: 'a', name: 'write_file', arguments: {} } as any)).resolves.toEqual({ ok: true });
    await expect(files.send({ id: 'shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    await expect(files.send({ id: 'desktop', action: 'call', caller_id: 'a', name: 'click', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(available).not.toHaveBeenCalled();
  });

  it('allows a shared desktop with shell and files disabled', async () => {
    const config = { ...defaults(), service: 'neb' as const, sharedAssets: ['desktop' as const], exec: false };
    const f = await fixture(async () => {}, false, false, name => allowsTool(config, name));
    const lease = await f.acquire('a');
    await expect(f.send({ id: 'click', action: 'call', caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence } as any)).resolves.toEqual({ ok: true });
    for (const name of ['run_command', 'read_file', 'write_file']) await expect(f.send({ id: name, action: 'call', caller_id: 'a', name, arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
  });

  it('does not replay duplicate requests and keeps resources occupied while work settles', async () => {
    const f = await fixture(); const lease = await f.acquire('a');
    let finish!: (value: any) => void;
    f.execute.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const request = { type: 'request' as const, id: 'work', action: 'call' as const, caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence };
    const first = f.broker.handle(request, f.execute);
    const second = f.broker.handle(request, f.execute);
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledTimes(1));
    await expect(f.acquire('b')).rejects.toMatchObject({ reason: 'permission_denied' });
    await f.broker.disconnect();
    await expect(f.acquire('b', 'after-disconnect')).rejects.toMatchObject({ reason: 'permission_denied' });
    finish({ ok: true });
    await expect(first).resolves.toEqual({ ok: true }); await second;
    expect((await f.acquire('b', 'after-complete')).owner).toBe('b');
  });

  it('counts UTF-8 result bytes, replays cached outcomes during drain and resets on disconnect', async () => {
    const result = '🌕'.repeat(8);
    const bytes = MAX_FRAME_BYTES + Buffer.byteLength(JSON.stringify({ result })) - 1;
    const { broker } = await fixture(undefined, true, true, undefined, { count: 10, bytes });
    const request = { type: 'request', id: 'work', action: 'call', caller_id: 'a', name: 'get_session', arguments: {} } as const;
    const execute = vi.fn(async () => result);
    await expect(broker.handle(request, execute)).resolves.toBe(result);
    expect(broker.draining).toBe(true);
    await expect(broker.handle(request, execute)).resolves.toBe(result);
    await expect(broker.handle({ ...request, id: 'new' }, execute)).rejects.toMatchObject({ reason: 'limit_exceeded' });
    expect(execute).toHaveBeenCalledTimes(1);
    await broker.disconnect();
    expect(broker.draining).toBe(false);
    const failed = vi.fn(async () => { throw new Error('example failure'.repeat(10)); });
    await expect(broker.handle(request, failed)).rejects.toThrow('example failure');
    expect(broker.draining).toBe(true);
    await expect(broker.handle(request, failed)).rejects.toThrow('example failure');
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent settlements without dropping waiters or replaying an overflowed operation', async () => {
    const { broker } = await fixture(undefined, true, true, undefined, { count: 10, bytes: 64 });
    const request = { type: 'request', id: 'work', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as const;
    let finish!: (value: string) => void;
    const execute = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const first = broker.handle(request, execute), duplicate = broker.handle(request, execute);
    const result = 'x'.repeat(32);
    await broker.handle({ ...request, id: 'other' }, async () => result);
    expect(broker.draining).toBe(true);
    finish(result);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([result, result]);
    await expect(broker.handle(request, execute)).rejects.toThrow('reconcile');
    await expect(broker.handle({ ...request, caller_id: 'b' }, execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    await expect(broker.handle({ ...request, id: 'other' }, execute)).resolves.toBe(result);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('ignores late settlements from a disconnected generation with a reused id', async () => {
    const { broker } = await fixture(undefined, true, true, undefined, { count: 10, bytes: MAX_FRAME_BYTES + 128 });
    const request = { type: 'request', id: 'work', action: 'call', caller_id: 'a', name: 'get_session', arguments: {} } as const;
    let finish!: (value: string) => void;
    const old = broker.handle(request, () => new Promise<string>(resolve => { finish = resolve; }));
    await broker.disconnect();
    await broker.handle(request, async () => 'new');
    finish('old'.repeat(128)); await old;
    expect(broker.draining).toBe(false);
    await expect(broker.handle(request, vi.fn())).resolves.toBe('new');
  });

  it('preserves uncertain work across repeated restarts and never resurrects leases', async () => {
    const f = await fixture(); const lease = await f.acquire('a');
    let finish!: (value: any) => void;
    const work = f.broker.handle({ type: 'request', id: 'work', action: 'call', caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence }, () => new Promise((resolve) => { finish = resolve; }));
    await vi.waitFor(async () => expect(JSON.parse(await readFile(f.path, 'utf8')).pending).toContain('work'));
    const restarted = new DeviceBroker(f.path, async () => {}, () => true); await restarted.start();
    expect(restarted.current()).toBeNull();
    await expect(restarted.handle({ type: 'request', id: 'try', action: 'acquire', caller_id: 'a', ttl_ms: 1000 }, f.execute)).rejects.toThrow('reconciliation');
    const again = new DeviceBroker(f.path, async () => {}, () => true); await again.start();
    await expect(again.handle({ type: 'request', id: 'try2', action: 'acquire', caller_id: 'a', ttl_ms: 1000 }, f.execute)).rejects.toThrow('reconciliation');
    finish({ ok: true }); await work;
  });

  it('blocks handoff after an admitted mutation reports ambiguous completion, including MCP errors', async () => {
    const f = await fixture(); const lease = await f.acquire('a');
    const request = { type: 'request' as const, id: 'uncertain', action: 'call' as const, caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence };
    const response = { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { reason: 'target_unavailable', message: 'Observation failed after input; completion unknown' } }) }] };
    await f.broker.handle(request, async () => response);
    expect(f.broker.coordination()).toEqual({ completion_unknown: true });
    await f.send({ id: 'release-uncertain', action: 'release', caller_id: 'a', lease_id: lease.id, fence: lease.fence } as any);
    await expect(f.acquire('b')).rejects.toThrow('reconciliation');
    const restarted = new DeviceBroker(f.path, async () => {}, () => true); await restarted.start();
    expect(restarted.coordination().completion_unknown).toBe(true);
    await expect(f.send({ id: 'shell-after-error', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).resolves.toEqual({ ok: true });
  });

  it('binds a deduplicated request ID to the exact caller and operation', async () => {
    const f = await fixture();
    const request = { type: 'request' as const, id: 'same', action: 'call' as const, caller_id: 'a', name: 'get_session', arguments: {} };
    await f.broker.handle(request, f.execute);
    await expect(f.broker.handle({ ...request, caller_id: 'b' }, f.execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    await expect(f.broker.handle({ ...request, name: 'read_file' }, f.execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('refuses to reconcile a missing or malformed local-only ledger', async () => {
    const f = await fixture();
    const state = f.path + '.local';
    await expect(reconcileDevice(state, true)).rejects.toMatchObject({ code: 'ENOENT' });
    const invalid = JSON.stringify({ fence: 2, pending: 'invalid' });
    await writeFile(state + '.lease.json', invalid);
    await expect(reconcileDevice(state, true)).rejects.toThrow('Invalid fencing ledger');
    expect(await readFile(state + '.lease.json', 'utf8')).toBe(invalid);
    await expect(readFile(state + '.lock')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires explicit local reconciliation with an exclusive daemon lock and advances fencing', async () => {
    const f = await fixture();
    const identity = `${f.path}.identity`;
    await writeFile(identity, '{}');
    await writeFile(`${identity}.lease.json`, JSON.stringify({ fence: 10, pending: ['old'], uncertain: true }));
    await expect(reconcileDevice(identity, false)).rejects.toThrow('confirm-idle');
    await writeFile(`${identity}.lock`, String(process.pid));
    await expect(reconcileDevice(identity, true)).rejects.toThrow('locked');
    await unlink(`${identity}.lock`);
    await expect(reconcileDevice(identity, true)).resolves.toEqual({ reconciled: true, fence: 11 });
    expect(JSON.parse(await readFile(`${identity}.lease.json`, 'utf8'))).toEqual({ fence: 11, pending: [], uncertain: false });
  });
});

describe('device status without desktop sharing', () => {
  it.each(([[], ['shell'], ['files']] as Array<Array<'desktop' | 'shell' | 'files'>>).map(assets => ({ assets })))('reports selected assets $assets without touching a native backend', async ({ assets }) => {
    const session = vi.fn(async () => { throw new Error('Native session must not be read'); });
    const status = vi.fn(() => { throw new Error('Native driver must not be inspected'); });
    const ctx = {
      config: { ...defaults(), service: 'neb' as const, sharedAssets: assets, exec: assets.includes('shell') || assets.includes('files') },
      desktop: { kind: 'windows' as const, displayName: 'unshared', sessionStatus: session, status },
    } as any;
    expect(await desktopSession(ctx)).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('not shared') });
    expect(await sessionInfo(ctx)).toMatchObject({ state: 'unavailable', shared_assets: assets, desktop_available: false, shell_available: assets.includes('shell'), files_available: assets.includes('files') });
    await expect(requireDesktop(ctx)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(session).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });
});
