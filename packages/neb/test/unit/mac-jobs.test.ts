import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Jobs } from '../../src/process/jobs.js';

it.skipIf(process.platform === 'win32')('enforces a Mac job timeout with no auxiliary tools on PATH', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'neb-mac-jobs-'));
  try {
    const jobs = new Jobs(directory, undefined, undefined, undefined, { platform: 'darwin' });
    const id = await jobs.start({ command: '/bin/sleep', args: ['30'], env: { PATH: '/nonexistent' }, timeout_ms: 150 });
    expect(await jobs.wait(id, 5000)).toMatchObject({ state: 'timed_out', exit_code: 124 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
