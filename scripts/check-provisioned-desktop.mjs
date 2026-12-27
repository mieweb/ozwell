import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

// Optional second half of the packaged check. Only the computer created by this run is destroyed.
export async function checkProvisionedDesktop(origin, token, request) {
  let seq = 0;
  async function mcp(name, args, agent = 'first') {
    const response = await fetch(origin + '/mcp', { method:'POST',
      headers:{ authorization:'Bearer ' + token, 'x-ozwell-user-id':'packaged-owner', 'x-ozwell-agent-name':agent,
        accept:'application/json, text/event-stream', 'content-type':'application/json' },
      body:JSON.stringify({ jsonrpc:'2.0', id:++seq, method:'tools/call', params:{ name, arguments:args } }) });
    assert.equal(response.status, 200);
    const body = await response.text();
    const data = body.startsWith('{') ? body : body.split(/\r?\n/).find(line=>line.startsWith('data: '))?.slice(6);
    assert(data, 'missing MCP response for ' + name);
    const rpc = JSON.parse(data);
    assert(!rpc.error, 'MCP protocol error on ' + name);
    return rpc.result;
  }
  const value = result => {
    if (result.isError) throw Error('MCP call failed: ' + result.content[0].text.replace(/https?:\/\/\S+/g, '[address]').slice(0,240));
    return JSON.parse(result.content[0].text);
  };
  async function useDesktop(device_id, duringLease = async () => {}) {
    const lease = value(await mcp('acquire_device', { device_id }));
    const credentials = { lease_id: lease.id, fence: lease.fence };
    try {
      value(await mcp('device_call', { device_id, name: 'list_windows', ...credentials }));
      assert((await mcp('acquire_device', { device_id }, 'second')).isError, 'competing agent acquired desktop');
      await duringLease(credentials);
    } finally {
      value(await mcp('release_device', { device_id, ...credentials }));
    }
    const next = value(await mcp('acquire_device', { device_id }, 'second'));
    assert(next.fence > credentials.fence);
    value(await mcp('release_device', { device_id, lease_id: next.id, fence: next.fence }, 'second'));
  }

  const inventory = value(await mcp('list_devices', {})).devices;
  const physical = inventory.find(device => device.online && device.name === 'packaged-test');
  assert(physical, 'The physical Neb should be visible to the same MCP client');
  if (physical.status.desktop_available) {
    await useDesktop(physical.device_id);
  } else {
    assert((await mcp('acquire_device', { device_id: physical.device_id })).isError);
    const shell = value(await mcp('device_call', { device_id: physical.device_id, name: 'run_command',
      arguments: { command: physical.status.platform === 'win32' ? '& "$env:SystemRoot\\System32\\whoami.exe"' : 'whoami', timeout_ms: 15000 } }));
    assert.equal(shell.exit_code, 0);
  }
  const vm = value(await mcp('create_computer', { display_name:'Standalone package acceptance' }));
  const instance_id = vm.instance_id;
  assert(instance_id, 'Expected new VM instance ID');
  try {
    console.log('Provisioned disposable X11 instance ' + instance_id);
    async function online() {
      for (let i=0; i<120; i++) {
        const device = (await (await request('')).json()).devices.find(d=>d.name===instance_id && d.online && d.status?.desktop_available);
        if (device) return device;
        await sleep(500);
      }
      throw Error('Newly provisioned VM did not enroll with an available desktop');
    }
    const device = await online();
    const device_id = device.device_id;
    const info = value(await mcp('get_computer', { instance_id }));
    assert.equal(info.device_id, device_id);
    const viewer = new URL(info.viewer_url);
    const direct = () => fetch(viewer.origin + '/api/v1/windows', {
      headers: { authorization: 'Bearer ' + viewer.searchParams.get('token') } });
    await useDesktop(device_id, async credentials => {
      assert((await mcp('list_windows', { instance_id, ...credentials }, 'second')).isError, 'VM alias admitted competing caller');
      assert([403, 409, 423, 429].includes((await direct()).status), 'direct appliance API admitted competing caller');
    });
    assert.equal((await direct()).status, 200, 'direct API should be usable again after release');
    value(await mcp('stop_computer',{ instance_id }));
    value(await mcp('start_computer',{ instance_id }));
    assert.equal((await online()).device_id,device_id,'Restart changed device identity');
    console.log('X11 desktop passed acquisition, control, cross-route denial, release, stop and restart.');
  } finally {
    value(await mcp('destroy_computer',{ instance_id }));
  }
}
