import { parseArgs } from 'node:util';
import { orchestratorOrigin } from './neb-launch.mjs';

const help = `Usage: ozwell devices list|login --server <origin> [--user <id>]

List a user's devices as JSON or print a one-time browser login link.
Set ORCHESTRATOR_TOKEN on a trusted host. The user defaults to OZWELL_USER_ID.
`;

export async function devices([action, ...args]) {
  const { values } = parseArgs({ args, options: {
    server: { type: 'string' }, user: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (!action || ['help', '-h', '--help'].includes(action) || values.help) return process.stdout.write(help);
  if (!['list', 'login'].includes(action) || !values.server) throw new Error(help.trim());
  const origin = orchestratorOrigin(values.server);
  const user = (values.user ?? process.env.OZWELL_USER_ID)?.trim();
  const token = process.env.ORCHESTRATOR_TOKEN;
  if (!user || !/^[\x20-\x7e]{1,256}$/.test(user)) throw new Error('Supply a user ID with --user or OZWELL_USER_ID.');
  if (!token || !/^[\x21-\x7e]+$/.test(token)) throw new Error('Set ORCHESTRATOR_TOKEN on a trusted host.');

  const login = action === 'login';
  const response = await fetch(origin + '/api/v1/devices' + (login ? '/browser' : ''), {
    redirect: 'error', signal: AbortSignal.timeout(15_000),
    // Older Orchestrators still require the alias.
    headers: { Authorization: 'Bearer ' + token, 'User-Id': user, 'X-Ozwell-User-Id': user, ...(login && { 'Content-Type': 'application/json' }) },
    ...(login && { method: 'POST', body: '{}' }),
  }).catch(() => { throw new Error('Could not reach the Orchestrator. Check --server.'); });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Orchestrator request failed (HTTP ${response.status}).`);
  }
  // Keep diagnostics independent of response bodies, including malformed JSON.
  const body = await response.json().catch(() => null);
  const invalid = new Error('Unexpected Orchestrator response.');
  if (login) {
    const url = body?.url;
    const prefix = origin + '/#login=';
    if (typeof url !== 'string' || !url.startsWith(prefix)
        || !/^[\w-]+$/.test(url.slice(prefix.length)) || url.includes(token)) throw invalid;
    console.log(url);
  } else {
    if (!Array.isArray(body?.devices)) throw invalid;
    const devices = body.devices.map(d => {
      if (typeof d?.device_id !== 'string' || typeof d.name !== 'string' || typeof d.online !== 'boolean'
          || d.device_id.includes(token) || d.name.includes(token)) throw invalid;
      return { device_id: d.device_id, name: d.name, online: d.online };
    });
    console.log(JSON.stringify({ devices }, null, 2));
  }
}
