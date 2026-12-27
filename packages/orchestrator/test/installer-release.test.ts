import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { installDownloads } from '../src/installer-release.ts';

afterEach(() => vi.unstubAllGlobals());

it('handles installer help and invalid options before creating directories or downloading', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'ozwell-installer-help-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const bin = fileURLToPath(new URL('../bin/ozwell-orchestrator', import.meta.url));
  const offline = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = () => { throw new Error('unexpected download') }");
  for (const args of [['--help'], ['-h'], ['help'], ['downloads', '--help'], ['--typo'], ['one', 'two']]) {
    const result = spawnSync(process.execPath, ['--import', offline, bin, 'installers', ...args], { cwd, encoding: 'utf8', timeout: 5000 });
    const help = args.some(arg => ['--help', '-h', 'help'].includes(arg));
    expect(result.status, result.stderr).toBe(help ? 0 : 2);
    expect(help ? result.stdout : result.stderr).toContain('ozwell-orchestrator installers [parent-directory]');
    expect(result.stderr).not.toMatch(/Downloading|unexpected download/);
    expect(await readdir(cwd)).toEqual([]);
  }
});

it('publishes complete pinned installers, verifies on retry and discards a failed transfer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'neb-release-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const body = 'integration test binary';
  const release = {
    tag: 'neb-standalone-v0.1.5',
    files: [{ name: 'neb-windows-x64.exe', sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length }],
  };
  const fetchRelease = vi.fn().mockResolvedValueOnce(new Response('x'.repeat(body.length)));
  vi.stubGlobal('fetch', fetchRelease);
  await expect(installDownloads(dir, release)).rejects.toThrow('incorrect download');
  expect(await readdir(dir)).toEqual([]);
  fetchRelease.mockResolvedValueOnce(new Response(body));
  const result = await installDownloads(dir, release);
  const file = join(result, release.files[0]!.name);
  expect(await readFile(file, 'utf8')).toBe(body);
  expect(await installDownloads(dir, release)).toBe(result);
  expect(fetchRelease).toHaveBeenCalledTimes(2);
  await writeFile(file, 'y'.repeat(body.length));
  await expect(installDownloads(dir, release)).rejects.toThrow('Wrong installer digest');
});
