import { writeFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCommand } from '../../src/process/exec.js';
import { Jobs } from '../../src/process/jobs.js';

const dirs: string[] = [];
const directory = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'neb-process-output-'));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
});

describe('immediate command output', () => {
  it('decodes split characters independently on each pipe and flushes an unfinished final character', async () => {
    const cwd = await directory();
    // The child waits for both prefix events, so the OS cannot coalesce the writes into one read.
    const script = `
      const out = Buffer.from('😀'), err = Buffer.from('€');
      process.stdout.write(Buffer.concat([Buffer.from('out:'), out.subarray(0, 2)]));
      process.stderr.write(Buffer.concat([Buffer.from('err:'), err.subarray(0, 1)]));
      const poll = setInterval(() => {
        if (!require('node:fs').existsSync('continue')) return;
        clearInterval(poll);
        process.stdout.write(out.subarray(2));
        process.stderr.write(Buffer.concat([err.subarray(1), Buffer.from([0xc2])]));
      }, 10);
    `;
    const live = { stdout: '', stderr: '' };
    let released = false;
    const result = await runCommand({ cmd: process.execPath, args: ['-e', script], cwd, timeout_ms: 5000 }, undefined, chunk => {
      if ('exit' in chunk) return;
      live[chunk.stream] += chunk.data;
      if (!released && live.stdout && live.stderr) {
        released = true;
        writeFileSync(join(cwd, 'continue'), '');
      }
    });
    expect(live).toEqual({ stdout: 'out:😀', stderr: 'err:€�' });
    expect(result).toMatchObject({ ...live, exit_code: 0, truncated: false });
  }, 10_000);

  it('caps the stored result in raw bytes and continues streaming a character across that cap', async () => {
    const limit = 8 * 1024 * 1024;
    let bytes = 0, last = '';
    const script = `process.stdout.write('é'.repeat(${limit / 2 - 1}) + '😀')`;
    const result = await runCommand({ cmd: process.execPath, args: ['-e', script] }, undefined, chunk => {
      if ('exit' in chunk || chunk.stream !== 'stdout') return;
      bytes += Buffer.byteLength(chunk.data);
      last = chunk.data;
    });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBe(limit - 2);
    expect(result.stdout.endsWith('é')).toBe(true);
    expect(bytes).toBe(limit + 2);
    expect(last.endsWith('😀')).toBe(true);
  }, 15_000);
});

async function liveJob() {
  const root = await directory();
  const id = 'j-000000000000';
  const dir = join(root, id);
  await mkdir(dir);
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ id, command: 'fixture', started: Date.now(), pid: process.pid }));
  return { jobs: new Jobs(root, undefined), id, dir, stdout: join(dir, 'stdout'), stderr: join(dir, 'stderr') };
}

describe('background output byte offsets', () => {
  it('retains unfinished characters for the next poll and consumes any leftover bytes at exit', async () => {
    const { jobs, id, dir, stdout, stderr } = await liveJob();
    const emoji = Buffer.from('😀'), euro = Buffer.from('€');
    await writeFile(stdout, Buffer.concat([Buffer.from('é'), emoji.subarray(0, 2)]));
    await writeFile(stderr, euro.subarray(0, 1));
    const first = await jobs.view(id);
    expect(first).toMatchObject({ stdout: 'é', stdout_offset: 2, stderr: '', stderr_offset: 0, state: 'running' });
    await appendFile(stdout, emoji.subarray(2));
    await appendFile(stderr, Buffer.concat([euro.subarray(1), Buffer.from([0xff, 0xc2])]));
    const second = await jobs.view(id, { stdout: first.stdout_offset, stderr: first.stderr_offset });
    expect(second).toMatchObject({ stdout: '😀', stdout_offset: 6, stderr: '€�', stderr_offset: 4 });
    const offsets = { stdout: second.stdout_offset, stderr: second.stderr_offset };
    expect(await jobs.view(id, offsets)).toMatchObject({ stdout: '', stderr: '', stderr_offset: 4 });
    await writeFile(join(dir, 'exit'), '0');
    expect(await jobs.view(id, offsets)).toMatchObject({ state: 'exited', stdout: '', stderr: '�', stderr_offset: 5 });
  });

  it('omits a character cut by the 50,000-byte tail and resumes at the next incomplete character', async () => {
    const { jobs, id, stdout } = await liveJob();
    const last = Buffer.from('漢');
    const text = 'a'.repeat(49_995);
    await writeFile(stdout, Buffer.concat([Buffer.from('😀' + text), last.subarray(0, 2)]));
    const first = await jobs.view(id);
    expect(first).toMatchObject({ truncated: true, stdout_offset: 49_999 });
    expect(first.stdout).toBe(text);
    await appendFile(stdout, last.subarray(2));
    expect(await jobs.view(id, { stdout: first.stdout_offset })).toMatchObject({ stdout: '漢', stdout_offset: 50_002, truncated: false });
  });
});

describe.runIf(process.platform === 'win32')('Windows PowerShell execution', () => {
  it('defaults bare cmdlets to PowerShell and honors explicit direct execution', async () => {
    for (const options of [{}, { args: [] }]) {
      const result = await runCommand({ cmd: 'Get-Location', ...options }, undefined);
      expect(result.exit_code, result.stderr).toBe(0);
      expect(result.stdout.trim()).not.toBe('');
    }
    await expect(runCommand({ cmd: 'Get-Location', shell: false }, undefined)).rejects.toMatchObject({ reason: 'path_not_found' });
  }, 30_000);

  it.each(['immediate', 'background'])('emits UTF-8 without a BOM for %s commands', async mode => {
    const command = "[Console]::Write('漢字😀 ' + $OutputEncoding.CodePage); [Console]::Error.Write('café')";
    const expected = { exit_code: 0, stdout: '漢字😀 65001', stderr: 'café' };
    if (mode === 'immediate') {
      expect(await runCommand({ cmd: command }, undefined)).toMatchObject(expected);
      return;
    }
    const jobs = new Jobs(await directory(), undefined);
    const id = await jobs.start({ command, timeout_ms: 15_000 });
    expect(await jobs.wait(id, 20_000)).toMatchObject({ ...expected, state: 'exited' });
  }, 40_000);
});
