import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { DeviceBroker } from '../../src/device/broker.js';
import { DeviceConnector } from '../../src/device/connector.js';
import type { DesktopLease } from '../../src/device/protocol.js';
import { buildMcp } from '../../src/mcp/server.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';
import { buildServer, type AppContext } from '../../src/server.js';

let dir: string, stateFile: string, ledger: string, lock: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'neb-startup-'));
  stateFile = join(dir, 'device.json');
  ledger = stateFile + '.lease.json';
  lock = stateFile + '.lock';
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

function fixture(url?: string, promptEnrollmentKey?: () => Promise<string>) {
  const broker = new DeviceBroker(ledger, async () => {}, () => false);
  const runtime = { broker, log: { info: vi.fn() }, status: vi.fn(), call: vi.fn(), close: vi.fn() };
  const connector = new DeviceConnector({ url, stateFile, runtime, promptEnrollmentKey });
  const connect = connector['connect'] = vi.fn(); // No outbound socket in these tests.
  return { broker, connector, connect, runtime };
}

describe('Neb device ledger startup', () => {
  it.each([
    { mode: 'local-only', url: undefined, pending: ['interrupted'], uncertain: false },
    { mode: 'connected', url: 'https://example.test', pending: [], uncertain: true },
  ])('restores the ledger under one exclusive lock in $mode mode before local HTTP and MCP admission', async ({ url, pending, uncertain }) => {
    await writeFile(ledger, JSON.stringify({ fence: 7, pending, uncertain }));
    const fetch = vi.fn(async () => Response.json({ device_id: 'test', connect_url: 'wss://example.test/device' }));
    vi.stubGlobal('fetch', fetch);
    const { broker, connector, connect } = fixture(url);
    const desktop = new UnsharedDesktop('macos');
    const ctx: AppContext = {
      config: { ...defaults('neb'), backend: 'macos', sharedAssets: ['desktop'], exec: false, tokenFile: join(dir, 'token') },
      desktop, broker, log: pino({ level: 'silent' }), token: 'owner', version: 'test',
      a11y: null, ptyAvailable: false, updater: null, browser: null,
    };
    const app = await buildServer(ctx);
    const server = buildMcp(ctx, () => ({ id: 'local', kind: 'agent' }));
    const client = new Client({ name: 'local', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      expect(() => broker.beginLocalControl()).toThrow();
      await connector.start(url ? 'key' : undefined);
      expect(connect).toHaveBeenCalledTimes(url ? 1 : 0);
      expect(fetch).toHaveBeenCalledTimes(url ? 1 : 0);
      if (!url) await expect(readFile(stateFile)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.parse(await readFile(ledger, 'utf8'))).toEqual({ fence: 8, pending: [], uncertain: true });
      await expect(connector.start()).rejects.toThrow('already started');
      const other = fixture(url ? undefined : 'https://example.test');
      await expect(other.connector.start()).rejects.toThrow('locked');
      await other.connector.stop();
      expect(other.runtime.close).not.toHaveBeenCalled();
      expect(await readFile(lock, 'utf8')).toBe(String(process.pid));
      expect(JSON.parse(await readFile(ledger, 'utf8')).fence).toBe(8);
      const response = await app.inject({ url: '/api/v1/screenshot', headers: { authorization: 'Bearer owner' } });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain('reconciliation');
      await server.connect(st);
      await client.connect(ct);
      const result = await client.callTool({ name: 'list_windows', arguments: {} });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('reconciliation') }] });
    } finally {
      await client.close(); await server.close(); await app.close(); await connector.stop(); await desktop.stop();
    }
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(ledger, 'utf8')).uncertain).toBe(true);
  });

  it('fails before creating an identity or requesting a one-time key if the ledger is invalid', async () => {
    await writeFile(ledger, '{}');
    const prompt = vi.fn(async () => 'unused');
    const { connector } = fixture('https://example.test', prompt);
    await expect(connector.start()).rejects.toThrow('invalid lease ledger');
    expect(prompt).not.toHaveBeenCalled();
    expect(await readFile(ledger, 'utf8')).toBe('{}');
    for (const path of [lock, stateFile]) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stops during pairing without consuming the key or unlocking an unfinished bootstrap', async () => {
    let finish!: (value: string) => void;
    const prompt = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { connector, connect } = fixture('https://example.test', prompt);
    const starting = connector.start();
    try {
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      const stopping = connector.stop();
      await expect(fixture().connector.start()).rejects.toThrow('locked');
      finish('unused');
      await Promise.all([starting, stopping]);
      expect(fetch).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { finish?.('unused'); await connector.stop(); }
  });

  it('keeps the identity locked until a local operation releases control', async () => {
    const { connector, broker, runtime } = fixture();
    await connector.start();
    const release = broker.beginLocalControl();
    const stopping = connector.stop();
    try {
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledOnce());
      expect(() => broker.beginLocalControl()).toThrow();
      await expect(fixture().connector.start()).rejects.toThrow('locked');
    } finally { release(); await stopping; }
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('holds the lock until an admitted desktop operation finishes writing its receipt', async () => {
    const { connector, broker, runtime } = fixture();
    await connector.start();
    const lease = await broker.handle({ type: 'request', action: 'acquire', id: 'lease', caller_id: 'a', ttl_ms: 30_000 }, vi.fn()) as DesktopLease;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const execute = vi.fn(() => pending);
    const work = broker.handle({ type: 'request', action: 'call', name: 'click', id: 'call', caller_id: 'a', lease_id: lease.id, fence: lease.fence, arguments: {} }, execute);
    try {
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      const stopping = connector.stop();
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledOnce());
      await expect(fixture().connector.start()).rejects.toThrow('locked');
      finish();
      await Promise.all([work, stopping]);
      expect(JSON.parse(await readFile(ledger, 'utf8')).pending).toEqual([]);
      await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { finish(); await connector.stop(); }
  });

  it('restores local-only state before binding the CLI listener and unlocks on listen failure', async () => {
    const busy = createServer();
    await new Promise<void>(resolve => busy.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = busy.address() as { port: number };
      const sharing = join(dir, 'sharing.json');
      await writeFile(sharing, JSON.stringify({ version: 1, assets: [] }));
      await writeFile(ledger, JSON.stringify({ fence: 9, pending: ['work'] }));
      const cli = fileURLToPath(new URL('../../src/neb/cli.ts', import.meta.url));
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NEB_')));
      await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', cli, '--port', String(port),
        '--sharing-file', sharing, '--token-file', join(dir, 'token'), '--connector-state-file', stateFile],
      { env, timeout: 10_000 })).rejects.toMatchObject({ stderr: expect.stringContaining('EADDRINUSE') });
      expect(JSON.parse(await readFile(ledger, 'utf8'))).toMatchObject({ pending: [], uncertain: true });
      for (const path of [lock, stateFile]) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { busy.close(); }
  }, 15_000);
});
