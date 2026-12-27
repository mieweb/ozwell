'use strict';

// A short-lived local client. AppKit starts this only after the owner requests
// the screen check. The exit status is the entire contract with the launcher.
// Never forward a tool result, frame, exception or socket path to its output.
const { dirname, isAbsolute } = require('node:path');
const { lstatSync } = require('node:fs');

const IDENTITY = 2, PERMISSION = 3, UNAVAILABLE = 5;

function structured(result) {
  if (!result || result.isError || result.action?.error) return;
  try { return JSON.parse(result.structuredJson); } catch { return; }
}

async function verify(driver, bundle, parent, pid) {
  const metadata = await driver.metadata();
  if (metadata.pid !== pid || metadata.embedded !== true || metadata.hostBundleId !== bundle) return IDENTITY;

  // The configured bundle ID is advisory. The health check also resolves the
  // driver's actual parent application independently through LaunchServices.
  const health = structured(await driver.callTool('health_report', JSON.stringify({ include: ['bundle_identity'] })));
  const check = health?.checks?.find(entry => entry.name === 'bundle_identity');
  const host = check?.data;
  if (check?.status !== 'pass' || host?.identity_source !== 'parent_application' ||
      host.parent_process_id !== parent || host.bundle_identifier !== bundle ||
      host.configured_bundle_identifier !== bundle) return IDENTITY;

  const permissions = structured(await driver.callTool('check_permissions', JSON.stringify({
    prompt: false, probe_direct_capture: false,
  })));
  const source = permissions?.source;
  if (source?.attribution !== 'host' || source.embedded !== true || source.host_bundle_id !== bundle ||
      source.pid !== pid || source.responsible_ppid !== parent || source.disclaim_env !== false) return IDENTITY;
  if (permissions.accessibility !== true || permissions.screen_recording !== true) return PERMISSION;

  // AppKit performs the actual frame check via ScreenCaptureKit. Avoid
  // getDesktopState here since the pinned driver can stage a temporary PNG.
  return 0;
}

async function main(args) {
  const [socket, bundle, hostPID, driverPID] = args;
  const pid = Number(driverPID);
  if (args.length !== 4 || !isAbsolute(socket) || !bundle || Number(hostPID) !== process.ppid ||
      !Number.isSafeInteger(pid) || pid <= 1) return IDENTITY;
  const directory = lstatSync(dirname(socket));
  const endpoint = lstatSync(socket);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) ||
      !endpoint.isSocket() || endpoint.uid !== process.getuid()) return IDENTITY;

  const { CuaDriver, DriverExecutionMode } = await import('@trycua/cua-driver');
  const driver = CuaDriver.connect(socket);
  try {
    if (driver.executionMode() !== DriverExecutionMode.Daemon) return IDENTITY;
    return await verify(driver, bundle, process.ppid, pid);
  } finally {
    // Release just this client's transport. In 0.38 the binding's destructor
    // sends session_end for its unique lease, leaving the helper running.
    try { await driver.shutdown(); }
    finally { driver.uniffiDestroy(); }
  }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => { process.exitCode = UNAVAILABLE; });
