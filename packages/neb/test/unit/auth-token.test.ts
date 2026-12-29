import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveToken } from '../../src/auth/token.js';

let dir: string, file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'neb-token-'));
  file = join(dir, 'token');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('daemon token provisioning', () => {
  it('uses explicit credentials without creating a token file', async () => {
    expect(await resolveToken('configured', file)).toEqual({ token: 'configured', source: 'config' });
    expect(await readdir(dir)).toEqual([]);
  });

  it('creates a missing private directory and reuses its token across restarts', async () => {
    const nested = join(dir, 'nested', 'token');
    const first = await resolveToken(undefined, nested);
    expect(first.source).toBe('generated');
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await readFile(nested, 'utf8')).toBe(first.token + '\n');
    expect(await resolveToken(undefined, nested)).toEqual({ token: first.token, source: 'file' });
    if (process.platform !== 'win32') expect((await stat(join(dir, 'nested'))).mode & 0o077).toBe(0);
  });

  it('publishes one complete private token for simultaneous creators in an accessible directory', async () => {
    if (process.platform !== 'win32') await chmod(dir, 0o755);
    const results = await Promise.all(Array.from({ length: 12 }, () => resolveToken(undefined, file)));
    const stored = await readFile(file, 'utf8');
    expect(stored).toMatch(/^[A-Za-z0-9_-]{43}\n$/);
    expect(results.filter(result => result.source === 'generated')).toHaveLength(1);
    for (const result of results) expect(result.token + '\n').toBe(stored);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(['token']);
  });

  it.each(['', ' \r\n'])('refuses an existing blank token file (%j) without writing a secret', async contents => {
    await writeFile(file, contents);
    if (process.platform !== 'win32') await chmod(file, 0o644);
    await expect(resolveToken(undefined, file)).rejects.toThrow(/empty.*remove.*retry/i);
    expect(await readFile(file, 'utf8')).toBe(contents);
    expect(await readdir(dir)).toEqual(['token']);
  });

  it('never replaces an existing credential or treats a read failure as permission to generate one', async () => {
    await writeFile(file, '  provisioned\r\n');
    expect(await resolveToken(undefined, file)).toEqual({ token: 'provisioned', source: 'file' });
    expect(await readFile(file, 'utf8')).toBe('  provisioned\r\n');
    const invalid = join(dir, 'directory');
    await mkdir(invalid);
    await expect(resolveToken(undefined, invalid)).rejects.toThrow();
    expect(await readdir(invalid)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('reads projected credentials but never generates through a symlink', async () => {
    const target = join(dir, 'projected');
    await symlink('projected', file);
    await expect(resolveToken(undefined, file)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['token']);
    await writeFile(target, '');
    await expect(resolveToken(undefined, file)).rejects.toThrow(/empty/i);
    expect(await readFile(target, 'utf8')).toBe('');
    await writeFile(target, 'mounted-secret\n');
    await chmod(target, 0o400);
    expect(await resolveToken(undefined, file)).toEqual({ token: 'mounted-secret', source: 'file' });
    expect(await readlink(file)).toBe('projected');
    expect((await stat(target)).mode & 0o777).toBe(0o400);
  });
});
