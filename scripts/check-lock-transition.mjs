import assert from 'node:assert/strict';
import { userInfo } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { packedMcp, mcpValue } from './packed-mcp.mjs';

// Use a fresh MCP device_call for each OS observation. device_status is a heartbeat snapshot.
export async function checkLockTransition(origin, token, device_id, whoami) {
  const mcp = packedMcp(origin, token, 20_000);
  const call = (name, args = {}) => mcp('device_call', { device_id, name, ...args });
  const session = () => call('get_session').then(mcpValue);
  const unlocked = await session();
  assert.equal(unlocked.state, 'available', 'Start with the provisioning user at an unlocked desktop');
  const lease = mcpValue(await mcp('acquire_device', { device_id, ttl_ms: 300_000 }));
  const credentials = { lease_id: lease.id, fence: lease.fence };
  try {
    const read = mcpValue(await call('list_windows', credentials));
    assert(Array.isArray(read.windows), 'The leased window-list call must return a window list');
    const competitor = await mcp('acquire_device', { device_id }, 'second');
    assert(competitor.isError && JSON.parse(competitor.content[0].text).error.reason === 'permission_denied',
      'Competing agent should be refused while the lease is held');
    console.log('READY TO LOCK: window-list succeeded and the competing agent was denied. Lock the screen within four minutes.');
    const deadline = Math.min(Date.now() + 240_000, lease.expires_at - 45_000);
    let state;
    while (Date.now() < deadline) {
      state = await session();
      if (state.state === 'locked') break;
      await sleep(750);
    }
    assert.equal(state?.state, 'locked', 'The provisioning OS session did not report locked before the deadline');
    const denied = await call('list_windows', credentials);
    assert(denied.isError, 'The same leased desktop call was still permitted after the OS locked');
    const { error } = JSON.parse(denied.content[0].text);
    assert.equal(error.reason, 'permission_denied');
    assert.match(error.message, /\blocked\b/i, 'The OS lock must be the reason for denial');
    const job = mcpValue(await call('run_command', { arguments: { command: whoami, timeout_ms: 15_000 } }));
    assert.equal(job.exit_code, 0, 'The explicitly shared shell must remain usable while locked');
    assert.equal(job.stdout.trim().split('\\').at(-1).toLowerCase(), userInfo().username.split('\\').at(-1).toLowerCase());
    assert.equal((await session()).state, 'locked', 'The OS session must still be locked after the shell call');
  } finally {
    // A successful release confirms the same lease/fence remained valid throughout the test.
    assert.equal(mcpValue(await mcp('release_device', { device_id, ...credentials })).released, true);
  }
  console.log('PASS: OS lock denied the held desktop lease, the owner shell kept working, and the same lease was released.');
}
