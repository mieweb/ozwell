import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { defaults } from '../../src/config.js';
import { removeTreeByEntry, withFiles } from '../../src/fs/index.js';
import { buildServer, type AppContext } from '../../src/server.js';
import { buildMcp } from '../../src/mcp/server.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';

const headers = { authorization: 'Bearer owner' };
let dir: string, shared: string, outside: string;
let desktop: UnsharedDesktop;
let app: Awaited<ReturnType<typeof buildServer>>, client: Client, server: ReturnType<typeof buildMcp>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'neb-files-'));
  shared = join(dir, 'selected');
  outside = join(dir, 'private');
  await mkdir(shared);
  await mkdir(outside);
  await writeFile(join(outside, 'report'), 'private');
  desktop = new UnsharedDesktop('macos');
  const ctx: AppContext = {
    config: { ...defaults('neb'), sharedAssets: ['files'], exec: true, fsRoot: shared, tokenFile: join(dir, 'token'), strictResponses: true },
    desktop, log: pino({ level: 'silent' }), token: 'owner', version: 'test',
    a11y: null, ptyAvailable: false, updater: null, browser: null,
  };
  app = await buildServer(ctx);
  server = buildMcp(ctx, () => ({ id: 'files', kind: 'agent' }));
  client = new Client({ name: 'file-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
});
afterEach(async () => {
  await client.close();
  await server.close();
  await app.close();
  await desktop.stop();
  await rm(dir, { recursive: true, force: true });
});

async function grant(path: string, method: 'GET' | 'PUT') {
  const response = await app.inject({ method: 'POST', url: '/api/v1/fs/sign', headers, payload: { path, method } });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().url as string;
}

describe('file sharing under a non-root directory', () => {
  it('signs one root-relative path and round-trips literal URL characters only once', async () => {
    const name = 'nested/notes %23 #1 café.txt';
    const put = await grant('/' + name, 'PUT');
    expect(put).toMatch(/^\/files\/nested\/notes%20%2523%20%231%20caf%C3%A9.txt\?/);
    expect((await app.inject({ url: put })).statusCode).toBe(403);
    const upload = await app.inject({ method: 'PUT', url: put, payload: 'correct', headers: { 'content-type': 'text/plain' } });
    expect(upload.statusCode, upload.body).toBe(200);
    expect(await readFile(join(shared, name), 'utf8')).toBe('correct');
    if (process.platform !== 'win32') expect((await stat(join(shared, name))).mode & 0o777).toBe(0o600);
    const get = await grant(name, 'GET');
    expect((await app.inject({ url: get })).body).toBe('correct');
    const partial = await app.inject({ url: get, headers: { range: 'bytes=1-3' } });
    expect([partial.statusCode, partial.body]).toEqual([206, 'orr']);
    expect((await app.inject({ url: get, headers: { range: 'bytes=10-' } })).statusCode).toBe(416);
    expect((await app.inject({ url: get.replace('notes', 'different') })).statusCode).toBe(403);
  });

  it('confines link traversal and missing children on HTTP and MCP including mutations', async () => {
    await symlink(outside, join(shared, 'link'), 'junction');
    await writeFile(join(shared, 'local'), 'keep');
    for (const url of ['/api/v1/fs?path=link', '/api/v1/fs/content?path=link/report', '/api/v1/fs/content?path=../private/report']) {
      expect((await app.inject({ url, headers })).statusCode, url).toBe(403);
    }
    for (const [url, payload] of [
      ['/api/v1/fs/mkdir', { path: 'link/new/child' }],
      ['/api/v1/fs/move', { from: 'local', to: 'link/other' }],
      ['/api/v1/fs/move', { from: 'link/report', to: 'report' }],
      ['/api/v1/fs/sign', { path: 'link/report' }],
    ] as const) expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode, url).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/fs?path=link/report', headers })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/v1/fs/content?path=link/new/file', headers, payload: 'changed' })).statusCode).toBe(403);
    for (const name of ['read_file', 'write_file']) {
      const result = await client.callTool({ name, arguments: { path: 'link/report', ...(name === 'write_file' && { content: 'changed' }) } });
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject([{ text: expect.stringContaining('permission_denied') }]);
    }
    expect(await readFile(join(outside, 'report'), 'utf8')).toBe('private');
    expect(await readdir(outside)).toEqual(['report']);
    expect(await readFile(join(shared, 'local'), 'utf8')).toBe('keep');
  });

  it('rechecks granted paths after a parent is replaced', async () => {
    await mkdir(join(shared, 'docs'));
    await writeFile(join(shared, 'docs', 'report'), 'shared');
    const get = await grant('docs/report', 'GET'), put = await grant('docs/report', 'PUT');
    await rename(join(shared, 'docs'), join(shared, 'original'));
    await symlink(outside, join(shared, 'docs'), 'junction');
    expect((await app.inject({ url: get })).statusCode).toBe(403);
    expect((await app.inject({ url: put, method: 'PUT', payload: 'changed' })).statusCode).toBe(403);
    expect(await readFile(join(outside, 'report'), 'utf8')).toBe('private');
  });

  it('retains one directory identity across HTTP and MCP even if the root is replaced', async () => {
    await writeFile(join(shared, 'report'), 'original');
    const get = await grant('report', 'GET');
    await rename(shared, join(dir, 'original'));
    await rename(outside, shared);
    const result = await client.callTool({ name: 'read_file', arguments: { path: 'report' } });
    expect(result.isError).toBe(true);
    expect((await app.inject({ url: get })).statusCode).toBe(403);
  });

  it('refuses root mutation and bounds MCP reads without restricting HTTP range reads', async () => {
    const path = join(shared, 'large');
    await writeFile(path, Buffer.alloc((1 << 20) + 1, 'x'));
    const read = await client.callTool({ name: 'read_file', arguments: { path: 'large' } });
    expect(read.content).toMatchObject([{ text: expect.stringContaining('limit_exceeded') }]);
    const range = await app.inject({ url: '/api/v1/fs/content?path=large', headers: { ...headers, range: 'bytes=1-3' } });
    expect([range.statusCode, range.body]).toEqual([206, 'xxx']);
    const removal = await app.inject({ method: 'DELETE', url: '/api/v1/fs?path=/&recursive=1', headers });
    expect(removal.statusCode).toBe(403);
    expect(await readdir(shared)).toEqual(['large']);
  });

  it.skipIf(process.platform === 'win32')('refuses final file links and dangling file links', async () => {
    for (const name of ['report', 'missing']) {
      await symlink(join(outside, name), join(shared, name));
      const result = await client.callTool({ name: 'write_file', arguments: { path: name, content: 'changed' } });
      expect(result.isError).toBe(true);
      expect((await app.inject({ url: '/api/v1/fs/content?path=' + name, headers })).statusCode).toBe(403);
    }
    expect(await readFile(join(outside, 'report'), 'utf8')).toBe('private');
    expect(await readdir(outside)).toEqual(['report']);
  });

  it('preflights junctions before single-entry deletion and removes nested folders bottom up', async () => {
    const nested = join(shared, '~', 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'local'), 'keep');
    await symlink(outside, join(nested, 'link'), 'junction');
    const config = { fsRoot: shared };
    const remove = () => withFiles(config, async files => removeTreeByEntry(files, './~', await files.stat('./~')));
    await expect(remove()).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(await readFile(join(outside, 'report'), 'utf8')).toBe('private');
    expect(await readFile(join(nested, 'local'), 'utf8')).toBe('keep');
    await rm(join(nested, 'link'));
    await remove();
    expect(await readdir(shared)).toEqual([]);
  });

  it('rejects a same-named replacement between enumeration and single-entry deletion', async () => {
    const path = join(shared, 'folder');
    await mkdir(path);
    await writeFile(join(path, 'report'), 'original');
    await withFiles({ fsRoot: shared }, async files => {
      const remove = files.remove.bind(files);
      vi.spyOn(files, 'remove').mockImplementationOnce(async (name, options) => {
        await rename(path, join(shared, 'old'));
        await mkdir(path);
        await writeFile(join(path, 'report'), 'replacement');
        return remove(name, options);
      });
      await expect(removeTreeByEntry(files, 'folder', await files.stat('folder'))).rejects.toMatchObject({ reason: 'permission_denied' });
    });
    expect(await readFile(join(path, 'report'), 'utf8')).toBe('replacement');
    expect(await readFile(join(shared, 'old', 'report'), 'utf8')).toBe('original');
  });

  it('lists files, moves into new folders and preserves the destination on checksum failure', async () => {
    await writeFile(join(shared, 'report'), 'original');
    const listing = await app.inject({ url: '/api/v1/fs?path=/', headers });
    expect(listing.json()).toMatchObject({ type: 'directory', entries: [{ name: 'report', type: 'file' }] });
    const move = await app.inject({ url: '/api/v1/fs/move', method: 'POST', headers, payload: { from: 'report', to: 'new/report' } });
    expect(move.statusCode, move.body).toBe(200);
    const put = await grant('new/report', 'PUT');
    expect((await app.inject({ url: put + '&sha256=bad', method: 'PUT', payload: 'changed' })).statusCode).toBe(422);
    expect(await readFile(join(shared, 'new/report'), 'utf8')).toBe('original');
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/fs?path=new&recursive=1', headers })).statusCode).toBe(200);
    expect(await readdir(shared)).toEqual([]);
  });
});
