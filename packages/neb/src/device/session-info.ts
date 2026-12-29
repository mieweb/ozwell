import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import type { AppContext } from '../server.js';
import type { DesktopSessionStatus } from '../session.js';
import { inContainer } from '../config.js';
import { ApiError } from '../errors.js';
import { hasAsset, sharedAssets } from '../neb/assets.js';

const exec = promisify(execFile);
const generation = randomUUID();

export function daemonUser(): { id: string; name: string } {
  const u = userInfo();
  return { id: u.uid >= 0 ? String(u.uid) : `${process.env.USERDOMAIN ?? ''}\\${u.username}`, name: u.username };
}

// Screen suffixes refer to the same X server. Never match a remote or
// SSH-forwarded display to a local logind session by display number alone.
function localDisplay(display: string): string | undefined {
  return /^(?:(?:unix|local)\/)?:(\d+)(?:\.\d+)?$/.exec(display)?.[1];
}

async function graphicalLogin(display: string, uid: string) {
  // The daemon can run under SSH or a service. Its own login (self or
  // XDG_SESSION_ID) says nothing about the owner or lock state of the X server.
  const options = { signal: AbortSignal.timeout(2000), maxBuffer: 64 * 1024 };
  const list = await exec('loginctl', ['list-sessions', '--no-legend', '--no-pager'], options);
  const sessions = new Map<string, string>();
  for (const line of list.stdout.trim().split('\n')) {
    const row = /^([A-Za-z0-9_]+)\s+(\d+)(?:\s|$)/.exec(line.trim());
    if (!row || row[1] === 'self' || row[1] === 'auto' || sessions.has(row[1])) return;
    sessions.set(row[1], row[2]);
  }

  // Query every listed session in one process. A disappearing session,
  // duplicate ID or partial reply cannot establish a unique owner.
  const properties = ['Id', 'User', 'Type', 'Display', 'Active', 'LockedHint', 'TimestampMonotonic'];
  const details = await exec('loginctl', [
    'show-session', ...sessions.keys(), '--all', '--no-pager', ...properties.map(key => `--property=${key}`),
  ], options);
  let match;
  for (const block of details.stdout.trim().split(/\n\n+/)) {
    const values = new Map<string, string>();
    for (const line of block.split('\n')) {
      const separator = line.indexOf('=');
      const key = line.slice(0, separator);
      if (separator <= 0 || values.has(key)) return;
      values.set(key, line.slice(separator + 1));
    }
    const id = values.get('Id'), user = values.get('User');
    if (!id || !user || sessions.get(id) !== user || !values.has('Display') || !values.get('Type')) return;
    sessions.delete(id);
    if (localDisplay(values.get('Display') ?? '') !== display) continue;
    const timestamp = values.get('TimestampMonotonic');
    if (match || user !== uid || values.get('Type') !== 'x11' || !timestamp || !/^[1-9]\d*$/.test(timestamp)) return;
    match = { id, timestamp, active: values.get('Active'), locked: values.get('LockedHint') };
  }
  return sessions.size === 0 ? match : undefined;
}

export async function desktopSession(ctx: Pick<AppContext, 'desktop'> & Partial<Pick<AppContext, 'config'>>): Promise<DesktopSessionStatus> {
  const base = { session_id: ctx.desktop.displayName, session_generation: generation, user: daemonUser() };
  // A status request must not discover apps or initialize a native driver when
  // the device owner shared only shell/files (or no assets at all).
  if (ctx.config && !hasAsset(ctx.config, 'desktop')) return { ...base, state: 'unavailable', reason: 'Desktop access is not shared by the device owner' };
  if (ctx.desktop.sessionStatus) return ctx.desktop.sessionStatus();
  if (!ctx.desktop.status().display.connected) return { ...base, state: 'unavailable', reason: 'Desktop backend is not connected' };
  if (ctx.desktop.kind !== 'x11' || (ctx.config?.service !== 'neb' && (process.platform !== 'linux' || inContainer())))
    return { ...base, state: 'available' };
  if (process.platform !== 'linux') return { ...base, state: 'unknown', reason: 'Cannot establish login/lock state for an actual X11 device on this platform' };
  try {
    const display = localDisplay(ctx.config?.display ?? ctx.desktop.displayName);
    const login = display && display === localDisplay(ctx.desktop.displayName) ? await graphicalLogin(display, base.user.id) : undefined;
    if (login) {
      const identity = { ...base, session_id: login.id, session_generation: login.timestamp };
      if (login.active === 'no') return { ...identity, state: 'inactive', reason: 'This login session is not active' };
      if (login.locked === 'yes') return { ...identity, state: 'locked', reason: 'The desktop is locked' };
      if (login.active === 'yes' && login.locked === 'no') return { ...identity, state: 'available' };
    }
  } catch { /* Missing evidence cannot authorize control of a physical desktop. */ }
  return { ...base, state: 'unknown', reason: 'Cannot verify a unique X11 login, owner and lock state for this display' };
}

export async function sessionInfo(ctx: Pick<AppContext, 'desktop' | 'config'>) {
  const desktop = await desktopSession(ctx);
  return {
    ...desktop, user: desktop.user ?? daemonUser(), backend: ctx.desktop.kind,
    shared_assets: sharedAssets(ctx.config),
    desktop_available: hasAsset(ctx.config, 'desktop') && desktop.state === 'available' && ctx.desktop.status().display.connected,
    shell_available: hasAsset(ctx.config, 'shell') && ctx.config.exec,
    files_available: hasAsset(ctx.config, 'files') && ctx.config.exec,
  };
}

async function availableSession(ctx: Pick<AppContext, 'desktop' | 'config'>) {
  const session = await desktopSession(ctx);
  if (session.state !== 'available') throw new ApiError('permission_denied', session.reason || `Desktop session is ${session.state}`, { feature: 'desktop.session' });
  return session;
}

export async function requireDesktop(ctx: Pick<AppContext, 'desktop' | 'config'>) {
  await availableSession(ctx);
}

/** A physical X11 read must finish in the same unlocked graphical login. */
export async function beginDesktopRead(ctx: Pick<AppContext, 'desktop' | 'config'>) {
  const { session_id, session_generation, user } = await availableSession(ctx);
  if (ctx.config.service !== 'neb' || ctx.desktop.kind !== 'x11') return;
  const uid = user?.id;
  return async () => {
    const current = await availableSession(ctx);
    if (current.session_id !== session_id || current.session_generation !== session_generation || current.user?.id !== uid)
      throw new ApiError('permission_denied', 'Desktop login changed during the read', { feature: 'desktop.session' });
  };
}

export const DESKTOP_READS = new Set(['screenshot', 'list_windows', 'get_ui_tree', 'find_element', 'get_clipboard']);

export const DESKTOP_TOOLS = new Set([
  ...DESKTOP_READS, 'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey',
  'activate_window', 'launch_app', 'ui_action', 'set_clipboard',
]);
export const SHELL_TOOLS = new Set(['run_command', 'command_output']);
export const FILE_TOOLS = new Set(['read_file', 'write_file']);

export function desktopRoute(path: string) {
  return /^\/api\/v1\/(?:screenshot|displays|cursor|input(?:\/|$)|clipboard|windows(?:\/|$)|a11y(?:\/|$)|apps\/launch|open|desktop\/theme)/.test(path) || path === '/websockify';
}
