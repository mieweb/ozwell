#!/usr/bin/env node
import { open, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeDeviceState } from './state-file.js';

/** Local operator action, never exposed as a remote tool or automatic recovery. */
export async function reconcileDevice(stateFile: string, confirmedIdle: boolean) {
  if (!confirmedIdle) throw new Error('Stop the daemon and verify all desktop work is idle, then supply --confirm-idle');
  // Local-only daemons have a ledger and lock path but no enrollment identity.
  // Validate the selected ledger under the same lock used for daemon startup.
  const lock = await open(`${stateFile}.lock`, 'wx', 0o600).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Connector is locked; stop it and resolve any stale lock before reconciliation');
    throw error;
  });
  try {
    await lock.writeFile(String(process.pid));
    const ledgerFile = `${stateFile}.lease.json`;
    const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'));
    if (!Number.isSafeInteger(ledger?.fence) || ledger.fence < 0 || ledger.fence >= Number.MAX_SAFE_INTEGER - 1 ||
        !Array.isArray(ledger.pending) || !ledger.pending.every((id: unknown) => typeof id === 'string') ||
        (ledger.uncertain !== undefined && typeof ledger.uncertain !== 'boolean'))
      throw new Error('Invalid fencing ledger; cannot reconcile');
    const next = { fence: ledger.fence + 1, pending: [], uncertain: false };
    await writeDeviceState(ledgerFile, JSON.stringify(next));
    return { reconciled: true, fence: next.fence };
  } finally { await lock.close(); await unlink(`${stateFile}.lock`); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const index = argv.indexOf('--state-file');
  if (argv.includes('--help')) {
    process.stdout.write('Stop the daemon, verify desktop operations are idle, then run:\nnode dist/device/reconcile.js --state-file <connector identity file> --confirm-idle\nThis records operator reconciliation; it does not stop or undo work.\n');
  } else if (index < 0 || !argv[index + 1] || argv.some((arg, i) => i !== index && i !== index + 1 && arg !== '--confirm-idle')) {
    process.stderr.write('Use --state-file <file> --confirm-idle after verified local reconciliation.\n'); process.exitCode = 2;
  } else {
    reconcileDevice(resolve(argv[index + 1]), argv.includes('--confirm-idle')).then(
      (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
      (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; },
    );
  }
}
