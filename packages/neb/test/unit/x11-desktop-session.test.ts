import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBackend } from '../../src/backend.js';
import { defaults, loadConfig } from '../../src/config.js';
import { desktopSession, requireDesktop, sessionInfo } from '../../src/device/session-info.js';

// Exercise the real configuration and authorization code without invoking
// loginctl or consulting the host's graphical login.
const command = vi.hoisted(() => vi.fn<(file: string, args: string[]) => Promise<{ stdout: string }>>());
vi.mock('node:child_process', async original => {
  const { promisify } = await import('node:util');
  return { ...await original<typeof import('node:child_process')>(), execFile: Object.assign(vi.fn(), { [promisify.custom]: command }) };
});
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), userInfo: () => ({ uid: 1000, username: 'owner' }),
}));

beforeEach(() => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
  vi.stubEnv('XDG_SESSION_ID', '8');
  vi.stubEnv('container', 'test');
});
afterEach(() => {
  command.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const graphical = { Id: 'c3', User: '1000', Type: 'x11', Display: ':2', Active: 'yes', LockedHint: 'no', TimestampMonotonic: '4567' };
const ssh = { ...graphical, Id: '8', Type: 'tty', Display: '', TimestampMonotonic: '9999' };
function evidence(...records: (typeof graphical)[]) {
  const list = records.map(s => `  ${s.Id}   ${s.User}  owner   -   -   active`).join('\n');
  const details = records.map(record => Object.entries(record).map(([key, value]) => `${key}=${value}`).join('\n')).join('\n\n');
  command.mockResolvedValueOnce({ stdout: list + '\n' }).mockResolvedValueOnce({ stdout: details + '\n' });
}
function fixture(display = ':2.0') {
  const config = loadConfig({ DISPLAY: 'localhost:10.0', NEB_DISPLAY: ':1' }, ['--backend', 'x11', '--display', display], 'neb').config;
  const desktop = { kind: 'x11', displayName: config.display, status: () => ({ display: { connected: true } }) } as DesktopBackend;
  return { desktop, config };
}

describe('physical X11 login evidence', () => {
  it('rejects an unlocked SSH login when the configured desktop is locked and rechecks after unlock', async () => {
    const ctx = fixture();
    const locked = { ...graphical, LockedHint: 'yes' };
    evidence(ssh, locked);
    await expect(sessionInfo(ctx)).resolves.toMatchObject({
      session_id: 'c3', session_generation: '4567', state: 'locked', desktop_available: false,
    });
    expect(command.mock.calls[0][0]).toBe('loginctl');
    expect(command.mock.calls[0][1]).toContain('list-sessions');
    expect(command.mock.calls[1][1]).toEqual(expect.arrayContaining(['show-session', '8', 'c3', '--property=User', '--property=Display', '--property=Type', '--property=LockedHint']));
    evidence(ssh, locked);
    await expect(requireDesktop(ctx)).rejects.toMatchObject({ reason: 'permission_denied' });
    evidence(ssh, graphical);
    await expect(sessionInfo(ctx)).resolves.toMatchObject({ session_id: 'c3', state: 'available', desktop_available: true });
  });

  it('honors NEB_DISPLAY when DISPLAY belongs to SSH and no session ID is inherited', async () => {
    vi.stubEnv('XDG_SESSION_ID', undefined);
    const ctx = fixture();
    ctx.config = loadConfig({ DISPLAY: 'localhost:10.0', NEB_DISPLAY: ':2' }, ['--backend', 'x11'], 'neb').config;
    evidence({ ...graphical, Id: '1', Display: ':0', LockedHint: 'yes' }, ssh, graphical);
    await expect(desktopSession(ctx)).resolves.toMatchObject({ state: 'available', session_id: 'c3', user: { id: '1000' } });
  });

  it('reports the actual inactive graphical login, even with an active SSH login', async () => {
    evidence({ ...graphical, Display: ':2.0', Active: 'no' }, ssh);
    await expect(desktopSession(fixture('unix/:2'))).resolves.toMatchObject({ state: 'inactive', session_id: 'c3' });
  });

  it.each([
    ['another UID', { User: '1001' }], ['different X display', { Display: ':20' }], ['missing display', { Display: '' }],
    ['SSH forwarding', { Display: 'localhost:2.0' }], ['text login', { Type: 'tty' }], ['XWayland', { Type: 'wayland' }],
    ['missing login timestamp', { TimestampMonotonic: '' }], ['missing active state', { Active: '' }],
    ['missing lock state', { LockedHint: '' }], ['unrecognized lock state', { LockedHint: 'false' }],
  ] as const)('fails closed for %s', async (_, change) => {
    evidence(ssh, { ...graphical, ...change });
    await expect(desktopSession(fixture())).resolves.toMatchObject({ state: 'unknown' });
  });

  it('rejects ambiguous display ownership even if only one candidate is unlocked', async () => {
    evidence(graphical, { ...graphical, Id: '9', Display: ':2.0', LockedHint: 'yes' });
    await expect(desktopSession(fixture())).resolves.toMatchObject({ state: 'unknown' });
  });

  it.each(['localhost:2.0', 'host:2', 'tcp/:2'])('never equates %s to the local display', async display => {
    await expect(desktopSession(fixture(display))).resolves.toMatchObject({ state: 'unknown' });
    expect(command).not.toHaveBeenCalled();
  });

  it('rejects a mismatch between the configured display and the connected backend', async () => {
    const ctx = fixture();
    ctx.config.display = ':3';
    await expect(desktopSession(ctx)).resolves.toMatchObject({ state: 'unknown' });
    expect(command).not.toHaveBeenCalled();
  });

  it('does not authorize an incomplete or inconsistent response from logind', async () => {
    const properties = Object.entries(graphical).map(([key, value]) => `${key}=${value}`).join('\n');
    for (const [list, details] of [
      ['c3 1000 owner\n8 1000 owner', properties], ['c3 1001 owner', properties],
      ['c3 1000 owner\n8 1000 owner', properties + '\n\nId=8\nUser=1000\nType=x11'],
      ['c3 1000 owner', properties + '\nLockedHint=no'], ['c3 1000 owner', properties.replace('Id=c3', 'Id=8')],
    ]) {
      command.mockResolvedValueOnce({ stdout: list }).mockResolvedValueOnce({ stdout: details });
      await expect(desktopSession(fixture())).resolves.toMatchObject({ state: 'unknown' });
    }
  });

  it('rejects missing logind evidence and command failures on a physical Neb inside a container', async () => {
    command.mockResolvedValueOnce({ stdout: '' }).mockRejectedValueOnce(new Error('no logind'));
    await expect(desktopSession(fixture())).resolves.toMatchObject({ state: 'unknown' });
    await expect(desktopSession(fixture())).resolves.toMatchObject({ state: 'unknown' });
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('keeps virtual and unshared desktops independent of the host login', async () => {
    const { desktop, config } = fixture();
    await expect(desktopSession({ desktop, config: defaults('computer') })).resolves.toMatchObject({ state: 'available' });
    await expect(desktopSession({ desktop, config: { ...config, sharedAssets: ['shell'] } })).resolves.toMatchObject({ state: 'unavailable' });
    expect(command).not.toHaveBeenCalled();
  });
});
