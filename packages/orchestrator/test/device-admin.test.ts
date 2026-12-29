import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceAdmin } from '../src/device-admin.ts';

vi.mock('node:crypto', async original => {
  const crypto = await original<typeof import('node:crypto')>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

describe('device-admin private output files', () => {
  let dir: string, destination: string, common: string[];
  const output = vi.fn();
  const enrollment = { token: 'one-time-secret', expires_at: 123, enroll_url: 'https://example.test/enroll' };
  const enroll = () => deviceAdmin([...common, 'enroll', '--out', destination], output);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'device-admin-'));
    const token = join(dir, 'management');
    await writeFile(token, 'admin-token', { mode: 0o600 });
    common = ['--token-file', token, '--user', 'owner'];
    destination = join(dir, 'output');
    output.mockClear();
    vi.stubGlobal('fetch', async () => Response.json(enrollment));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])('rejects inherited command %s before reading credentials', async command => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const argv = ['--token-file', join(dir, 'missing'), '--user', 'owner', command, 'device'];
    await expect(deviceAdmin(argv, output)).rejects.toThrow('Choose a command');
    expect(request).not.toHaveBeenCalled();
    expect(output).not.toHaveBeenCalled();
  });

  it('overwrites a readable file without exposing the credential to readers holding the old inode', async () => {
    await writeFile(destination, 'public contents');
    await chmod(destination, 0o644);
    const previous = await open(destination, 'r');
    try {
      await enroll();
      expect(await previous.readFile('utf8')).toBe('public contents');
      expect(await readFile(destination, 'utf8')).toBe(enrollment.token + '\n');
      if (process.platform !== 'win32') expect((await lstat(destination)).mode & 0o777).toBe(0o600);
      expect(output).toHaveBeenCalledOnce();
      expect(output.mock.calls[0]![0]).not.toContain(enrollment.token);
    } finally { await previous.close(); }
  });

  it.skipIf(process.platform === 'win32')('replaces an output symlink without writing or chmodding its target', async () => {
    const target = join(dir, 'other-file');
    await writeFile(target, 'unchanged');
    await chmod(target, 0o644);
    await symlink(target, destination);
    await enroll();
    expect((await lstat(destination)).isFile()).toBe(true);
    expect(await readFile(destination, 'utf8')).toBe(enrollment.token + '\n');
    expect(await readFile(target, 'utf8')).toBe('unchanged');
    expect((await lstat(target)).mode & 0o777).toBe(0o644);
  });

  it('does not overwrite or clean up another file on an exclusive-open collision', async () => {
    const id = randomUUID();
    const collision = join(dir, `.ozwell-${id}.tmp`);
    await writeFile(collision, 'another writer');
    await writeFile(destination, 'previous output');
    vi.mocked(randomUUID).mockReturnValueOnce(id);
    await expect(enroll()).rejects.toMatchObject({ code: 'already-exists' });
    expect(await readFile(collision, 'utf8')).toBe('another writer');
    expect(await readFile(destination, 'utf8')).toBe('previous output');
    expect(output).not.toHaveBeenCalled();
  });

  it('removes its private staging file if the destination cannot be replaced', async () => {
    await mkdir(destination);
    await expect(enroll()).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(['management', 'output']);
    expect((await lstat(destination)).isDirectory()).toBe(true);
    expect(output).not.toHaveBeenCalled();
  });

  it('reads the existing lease before privately replacing it on renewal', async () => {
    const lease = { id: 'lease', fence: 7, expires_at: 10 };
    await writeFile(destination, JSON.stringify(lease), { mode: 0o644 });
    const next = { ...lease, expires_at: 20 };
    const request = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(next));
    vi.stubGlobal('fetch', request);
    await deviceAdmin([...common, 'renew', 'device', '--lease-file', destination], output);
    expect(JSON.parse(String(request.mock.calls[0]![1].body))).toEqual({ lease_id: lease.id, fence: lease.fence });
    expect(JSON.parse(await readFile(destination, 'utf8'))).toEqual(next);
    if (process.platform !== 'win32') expect((await lstat(destination)).mode & 0o777).toBe(0o600);
  });
});
