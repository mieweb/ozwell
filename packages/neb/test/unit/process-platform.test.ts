import { execFile, spawn } from 'node:child_process';
import { renameSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Jobs } from '../../src/process/jobs.js';
import { commandPlan, killCommandTree, taskkillPlan, type WorkerRequest } from '../../src/process/job-worker.js';
import { runCommand } from '../../src/process/exec.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const root = await mkdtemp(join(tmpdir(), 'oz-process-platform-'));
const managers: Jobs[] = [];
afterAll(async () => {
  for (const manager of managers) {
    for (const job of await manager.list()) if (job.state === 'running') await manager.cancel(job.job_id);
  }
  await rm(root, { recursive: true, force: true });
});
const workerJobs = (name: string) => {
  const jobs = new Jobs(join(root, name), undefined);
  managers.push(jobs);
  return jobs;
};
const nodeJob = (script: string, extra: Partial<WorkerRequest> = {}) => ({ command: process.execPath, args: ['-e', script], shell: false, ...extra });

it('refuses to discard separate arguments in shell mode before spawning a process or creating a job', async () => {
  const jobs = workerJobs('conflicting-options');
  const options = { shell: true, args: ['literal'] };
  await expect(runCommand({ cmd: 'echo', ...options }, undefined)).rejects.toMatchObject({ reason: 'invalid_request' });
  await expect(jobs.start({ command: 'echo', ...options })).rejects.toMatchObject({ reason: 'invalid_request' });
  expect(await jobs.list()).toEqual([]);
});

it.skipIf(process.platform === 'win32')('runs a literal POSIX job executable with shell disabled and no arguments', async () => {
  const jobs = workerJobs('posix');
  const command = join(root, "owner's tool $HOME");
  await writeFile(command, '#!/bin/sh\nprintf "literal %s" "$#"\n', { mode: 0o700 });
  for (const options of [{}, { args: [] }]) {
    const id = await jobs.start({ command, shell: false, ...options });
    expect(await jobs.wait(id, 5000)).toMatchObject({ state: 'exited', exit_code: 0, stdout: 'literal 0' });
  }
});

it('does not signal a saved legacy PID or accept a cancellation marker as a result', async () => {
  const jobsRoot = join(root, 'legacy');
  const jobs = new Jobs(jobsRoot, undefined);
  const id = 'j-000000000000', pid = 2 ** 22 - 2;
  const dir = join(jobsRoot, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ id, command: 'fixture', started: Date.now(), pid }));
  let alive = true;
  const kill = process.kill.bind(process);
  const probe = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (Math.abs(target) !== pid) return kill(target, signal);
    if (!alive) throw Object.assign(new Error('exited'), { code: 'ESRCH' });
    return true;
  });
  try {
    await expect(jobs.cancel(id)).rejects.toMatchObject({ reason: 'feature_unsupported' });
    expect(probe.mock.calls.filter(([target]) => Math.abs(target) === pid)).toEqual([[pid, 0]]);
    await expect(readFile(join(dir, 'cancelled'))).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(join(dir, 'cancelled'), '');
    alive = false;
    expect(await jobs.view(id)).toMatchObject({ state: 'lost', exit_code: null });
    await writeFile(join(dir, 'exit'), '0\n');
    expect(await jobs.cancel(id)).toMatchObject({ state: 'exited', exit_code: 0 });
  } finally { probe.mockRestore(); }
});

it('surfaces POSIX group signal failures without killing only the leader', async () => {
  const child = { pid: 123, kill: vi.fn() };
  const probe = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
  });
  try {
    await expect(killCommandTree(child, 'linux')).rejects.toMatchObject({ code: 'EPERM' });
    expect(probe).toHaveBeenCalledWith(-123, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
  } finally { probe.mockRestore(); }
});

it.each(['legacy', 'node'])('observes the %s completion record published as the worker exits', async worker => {
  const jobsRoot = join(root, 'finish-' + worker);
  const id = 'j-000000000000', pid = 2 ** 22 - 2;
  const dir = join(jobsRoot, id);
  const node = worker === 'node';
  const record = join(dir, node ? 'receipt.json' : 'exit');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ id, command: 'fixture', started: Date.now(), pid, worker: node ? 'node' : undefined }));
  await writeFile(join(dir, 'stdout'), 'done');
  await writeFile(record + '.tmp', node ? JSON.stringify({ state: 'exited', exit_code: 124, finished: Date.now() }) : '0\n');
  const kill = process.kill.bind(process);
  const probe = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target !== pid || signal !== 0) return kill(target, signal);
    // Publish the receipt immediately before the first observation of a dead PID.
    renameSync(record + '.tmp', record);
    throw Object.assign(new Error('exited'), { code: 'ESRCH' });
  });
  try {
    expect(await new Jobs(jobsRoot, undefined).wait(id, 0)).toMatchObject({ state: 'exited', exit_code: node ? 124 : 0, stdout: 'done' });
  } finally { probe.mockRestore(); }
});

describe('Windows process command boundaries', () => {
  it('encodes PowerShell command strings without interpolating argv, Unicode or shell text into a command line', () => {
    const text = "Write-Output 'a & b; $(literal) 漢字'; exit 3";
    const plan = commandPlan(text, undefined, true, 'win32');
    expect(plan.file).toBe('powershell.exe');
    expect(plan.args.slice(0, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(plan.args.at(-1)!, 'base64').toString('utf16le');
    expect(script).toContain(text);
    const preamble = script.slice(0, script.indexOf(text));
    expect(preamble).toContain('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    expect(preamble).toContain('$OutputEncoding = [Console]::OutputEncoding');
    expect(plan.args).not.toContain(text);
    const args = ['a & b', '$(literal)', "it's", '漢字'];
    expect(commandPlan('C:\\Program Files\\tool.exe', args, false, 'win32')).toEqual({ file: 'C:\\Program Files\\tool.exe', args });
    expect(commandPlan('exit 7', undefined, true, 'linux')).toEqual({ file: '/bin/sh', args: ['-c', 'exit 7'] });
  });

  it('terminates the Windows child tree using taskkill argv and never targets a negative PID', async () => {
    expect(taskkillPlan(123)).toEqual({ file: 'taskkill.exe', args: ['/PID', '123', '/T', '/F'] });
    expect(() => taskkillPlan(0)).toThrow('Invalid');
    const mock = vi.mocked(execFile);
    mock.mockImplementationOnce(((_file: string, _args: string[], _options: unknown, callback: (error: null) => void) => {
      callback(null); return {};
    }) as typeof execFile);
    const kill = vi.fn();
    await killCommandTree({ pid: 123, kill }, 'win32');
    expect(mock).toHaveBeenLastCalledWith('taskkill.exe', ['/PID', '123', '/T', '/F'], expect.objectContaining({ windowsHide: true, timeout: 5000 }), expect.any(Function));
    expect(kill).not.toHaveBeenCalled();
  });

  it('preserves direct execution, stdout/stderr and abort behavior without depending on a desktop', async () => {
    const result = await runCommand({ cmd: process.execPath, args: ['-e', "process.stdout.write('ok');process.stderr.write('err');process.exitCode=3"], shell: false }, undefined);
    expect(result).toMatchObject({ exit_code: 3, stdout: 'ok', stderr: 'err', timed_out: false });
    const abort = new AbortController();
    const running = runCommand({ cmd: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], shell: false }, undefined, undefined, abort.signal);
    abort.abort();
    expect((await running).exit_code).not.toBe(0);
  });
});

describe('durable Node background worker', () => {
  it('captures direct argv, stdin, environment and cwd, then reports the same receipt after manager restart', async () => {
    const jobs = workerJobs('restart');
    const cwd = join(root, 'working directory');
    await mkdir(cwd);
    const script = "process.stdin.resume();let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({s,env:process.env.OZ_JOB_FIXTURE,cwd:process.cwd(),arg:process.argv[1]}));process.stderr.write('diagnostic');process.exitCode=3})";
    const id = await jobs.start(nodeJob(script, { args: ['-e', script, 'literal & $value'], stdin: 'input text', env: { OZ_JOB_FIXTURE: 'fixture value' }, cwd }));
    const restarted = new Jobs(join(root, 'restart'), undefined);
    managers.push(restarted);
    const done = await restarted.wait(id, 5000);
    expect(done).toMatchObject({ state: 'exited', exit_code: 3, stderr: 'diagnostic' });
    expect(JSON.parse(done.stdout)).toMatchObject({ s: 'input text', env: 'fixture value', arg: 'literal & $value' });
    expect(JSON.parse(done.stdout).cwd).toMatch(/working directory$/);
    const receipt = JSON.parse(await readFile(join(root, 'restart', id, 'receipt.json'), 'utf8'));
    expect(receipt).toMatchObject({ version: 1, state: 'exited', exit_code: 3 });
    await expect(readFile(join(root, 'restart', id, 'request.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('enforces timeout and cancellation through the surviving worker and writes durable exit receipts', async () => {
    const jobs = workerJobs('termination');
    const timed = await jobs.start(nodeJob('setInterval(()=>{},1000)', { timeout_ms: 100 }));
    expect(await jobs.wait(timed, 5000)).toMatchObject({ state: 'timed_out', exit_code: 124 });
    const cancelled = await jobs.start(nodeJob('setInterval(()=>{},1000)'));
    const restarted = new Jobs(join(root, 'termination'), undefined);
    managers.push(restarted);
    expect(await restarted.cancel(cancelled)).toMatchObject({ state: 'cancelled', exit_code: null });
    expect(JSON.parse(await readFile(join(root, 'termination', cancelled, 'receipt.json'), 'utf8'))).toMatchObject({ state: 'cancelled', exit_code: null });
    expect(await readFile(join(root, 'termination', cancelled, 'exit'), 'utf8')).toMatch(/\d+/);
    const ordinary = await jobs.start(nodeJob('process.exit(124)'));
    expect(await jobs.wait(ordinary, 5000)).toMatchObject({ state: 'exited', exit_code: 124 });
  });

  it('records command startup errors instead of leaving an unpollable running job', async () => {
    const jobs = workerJobs('spawn-error');
    const id = await jobs.start({ command: 'definitely-not-an-ozwell-command-123', args: ['literal'], shell: false });
    expect(await jobs.wait(id, 5000)).toMatchObject({ state: 'exited', exit_code: 127, stderr: expect.stringContaining('ENOENT') });
  });

  it('reports lost rather than treating a cancellation request as proof a vanished worker stopped its command', async () => {
    const jobs = workerJobs('lost');
    const dir = join(root, 'lost', 'j-000000000000');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'meta.json'), JSON.stringify({ id: 'j-000000000000', command: 'fixture', started: Date.now(), pid: 2 ** 22 - 1, worker: 'node' }));
    await writeFile(join(dir, 'cancelled'), '');
    expect(await jobs.view('j-000000000000')).toMatchObject({ state: 'lost', exit_code: null });
  });

  it('finishes after its launcher exits, independently of any server process or IPC connection', async () => {
    const dir = join(root, 'orphan');
    await mkdir(dir);
    const request: WorkerRequest = { ...nodeJob("setTimeout(()=>process.stdout.write('survived'),200)"), id: 'j-000000000000',
      timeout_ms: 5000, started: Date.now(), description: 'survival fixture' };
    await writeFile(join(dir, 'request.json'), JSON.stringify(request));
    const worker = fileURLToPath(new URL('../../src/process/job-worker.ts', import.meta.url));
    const launcher = "const {spawn}=require('node:child_process');spawn(process.execPath,process.argv.slice(1),{detached:true,stdio:'ignore'}).unref()";
    await promisify(execFile)(process.execPath, ['-e', launcher, worker, dir]);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(dir, 'receipt.json'), 'utf8'))).toMatchObject({ state: 'exited', exit_code: 0 }), { timeout: 5000 });
    expect(await readFile(join(dir, 'stdout'), 'utf8')).toBe('survived');
  });
});
