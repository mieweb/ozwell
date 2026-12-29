import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Jobs } from '../../src/process/jobs.js';

describe.skipIf(process.platform !== 'linux')('Linux background jobs', () => {
  async function fixture() {
    const cwd = await mkdtemp(join(tmpdir(), 'neb-linux-jobs-'));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const root = join(cwd, 'jobs');
    return { cwd, root, jobs: new Jobs(root, ':fixture') };
  }

  it.each(['cancelled', 'timed_out'] as const)('stops child writes before reporting %s', async state => {
    const { cwd, root, jobs } = await fixture();
    // The shell waits for a separate writer. Bound its lifetime even if cancellation fails.
    const id = await jobs.start({
      command: '(i=0; while [ "$i" -lt 80 ]; do printf x >> pulse; i=$((i+1)); sleep 0.05; done) & wait',
      cwd, timeout_ms: state === 'cancelled' ? 5000 : 750,
    });
    const bytes = async () => (await stat(join(cwd, 'pulse'))).size;
    await vi.waitFor(async () => expect(await bytes()).toBeGreaterThan(0), { timeout: 2000 });

    // A replacement server must also be able to cancel the running job.
    const resumed = new Jobs(root, undefined);
    const done = state === 'cancelled' ? await resumed.cancel(id) : await resumed.wait(id, 3000);
    expect(done).toMatchObject({ state, exit_code: state === 'cancelled' ? null : 124 });
    const acknowledged = await bytes();
    await sleep(250);
    expect(await bytes()).toBe(acknowledged);
    expect((await jobs.view(id)).state).toBe(state);
  });

  it('preserves a completed command’s own exit 124 on a later cancel', async () => {
    const { cwd, jobs } = await fixture();
    const id = await jobs.start({ command: 'printf "%s" "$DISPLAY"; exit 124', cwd });
    const done = await jobs.wait(id, 3000);
    expect(done).toMatchObject({ state: 'exited', exit_code: 124, stdout: ':fixture' });
    expect(await jobs.cancel(id)).toEqual(done);
  });
});
