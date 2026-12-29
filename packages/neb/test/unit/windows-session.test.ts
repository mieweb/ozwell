import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createWindowsSessionProbe, windowsSessionStatus, type WindowsSessionEvidence } from '../../src/windows/session.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

const evidence: WindowsSessionEvidence = { sessionId: 3, sid: 'S-1-5-21-123-1001', name: 'LAB\\operator', logonTime: '134086000000000000', connectionState: 0, flags: 1, inputDesktop: 'Default' };

describe('Windows native login-session evidence', () => {
  it('binds available state to the actual SID, session and exact logon generation', () => {
    const first = windowsSessionStatus(evidence);
    expect(first).toEqual({ state: 'available', session_id: 'windows:3', session_generation: 'S-1-5-21-123-1001:3:134086000000000000', user: { id: evidence.sid, name: evidence.name } });
    expect(windowsSessionStatus({ ...evidence, flags: 0 })).toMatchObject({ state: 'locked', session_generation: first.session_generation });
    expect(windowsSessionStatus({ ...evidence, logonTime: '134086000000000001' }).session_generation).not.toBe(first.session_generation);
  });

  it('never mistakes a service, disconnected RDP session or secure desktop for an available desktop', () => {
    expect(windowsSessionStatus({ ...evidence, sessionId: 0 })).toMatchObject({ state: 'inactive' });
    expect(windowsSessionStatus({ ...evidence, connectionState: 4 })).toMatchObject({ state: 'inactive' });
    expect(windowsSessionStatus({ ...evidence, connectionState: 4, flags: 0 })).toMatchObject({ state: 'inactive' });
    expect(windowsSessionStatus({ ...evidence, inputDesktop: 'Winlogon' })).toMatchObject({ state: 'unavailable' });
    expect(windowsSessionStatus({ ...evidence, flags: 0, inputDesktop: undefined })).toMatchObject({ state: 'locked' });
  });

  it('fails closed when native identity, lock flags, input desktop or generation is missing', () => {
    for (const change of [{ flags: -1 }, { flags: undefined }, { inputDesktop: undefined }, { logonTime: undefined }, { sid: '' }, { error: 'WTSInfoEx query failed' }, { sessionId: NaN }]) {
      expect(windowsSessionStatus({ ...evidence, ...change })).toMatchObject({ state: 'unknown' });
    }
  });

  it('does not invoke a Windows subprocess on another host', async () => {
    const query = vi.fn(async () => evidence);
    const probe = createWindowsSessionProbe({ platform: 'darwin', query });
    expect(await probe()).toMatchObject({ state: 'unavailable' });
    expect(query).not.toHaveBeenCalled();
  });

  it('coalesces concurrent probes without caching a previously unlocked state', async () => {
    const query = vi.fn(async () => evidence);
    const probe = createWindowsSessionProbe({ platform: 'win32', query });
    const states = await Promise.all([probe(), probe()]);
    expect(states[0].state).toBe('available');
    expect(query).toHaveBeenCalledTimes(1);
    query.mockResolvedValueOnce({ ...evidence, flags: 0 });
    expect(await probe()).toMatchObject({ state: 'locked' });
    query.mockRejectedValueOnce(new Error('PowerShell unavailable'));
    expect(await probe()).toMatchObject({ state: 'unknown' });
  });

  it('serializes fresh samples and only shares one started after each caller arrived', async () => {
    const replies: ((result: WindowsSessionEvidence) => void)[] = [];
    const query = () => new Promise<WindowsSessionEvidence>(resolve => { replies.push(resolve); });
    const probe = createWindowsSessionProbe({ platform: 'win32', query });
    const heartbeat = probe();
    const dispatch = probe({ fresh: true }), readback = probe({ fresh: true });
    expect(probe()).toBe(heartbeat);
    expect(replies).toHaveLength(1);
    replies[0](evidence);
    expect((await heartbeat).state).toBe('available');
    expect(replies).toHaveLength(2);
    const later = probe({ fresh: true });
    expect(replies).toHaveLength(2);
    replies[1]({ ...evidence, flags: 0 });
    expect((await Promise.all([dispatch, readback])).map(status => status.state)).toEqual(['locked', 'locked']);
    expect(replies).toHaveLength(3);
    replies[2]({ ...evidence, inputDesktop: 'Winlogon' });
    expect((await later).state).toBe('unavailable');
  });

  it('does not restart the helper for a queued check after close', async () => {
    let reply!: (result: WindowsSessionEvidence) => void;
    const query = vi.fn(() => new Promise<WindowsSessionEvidence>(resolve => { reply = resolve; }));
    const probe = createWindowsSessionProbe({ platform: 'win32', query });
    const heartbeat = probe(), dispatch = probe({ fresh: true });
    await probe.close?.();
    reply(evidence);
    expect((await heartbeat).state).not.toBe('available');
    expect((await dispatch).state).not.toBe('available');
    expect(query).toHaveBeenCalledOnce();
  });

  it('ignores late output from a timed-out helper during a queued fresh sample', async () => {
    vi.useFakeTimers();
    const helper = () => Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    const old = helper(), current = helper();
    spawn.mockReturnValueOnce(old).mockReturnValueOnce(current);
    const probe = createWindowsSessionProbe({ platform: 'win32' });
    try {
      const heartbeat = probe(), dispatch = probe({ fresh: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await heartbeat).state).toBe('unknown');
      expect(old.kill).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledTimes(2);
      old.stdout.write(JSON.stringify(evidence) + '\n');
      current.stdout.write(JSON.stringify({ ...evidence, flags: 0 }) + '\n');
      expect((await dispatch).state).toBe('locked');
    } finally {
      const closed = probe.close?.();
      current.emit('close');
      await closed;
      vi.useRealTimers();
      spawn.mockReset();
    }
  });
});
