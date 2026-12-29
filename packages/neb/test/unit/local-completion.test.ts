import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import pino from 'pino';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { DeviceConnector } from '../../src/device/connector.js';
import { markDesktopDispatch } from '../../src/device/dispatch.js';
import { createNebRuntime } from '../../src/device/runtime.js';
import { ApiError, REASON_STATUS, type Reason } from '../../src/errors.js';
import { buildMcp } from '../../src/mcp/server.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';
import { buildServer, type AppContext } from '../../src/server.js';

type Transport = 'HTTP' | 'MCP';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'neb-local-completion-'));
  const stateFile = join(dir, 'device.json');
  // No native driver, listener or Orchestrator connection. Both local transports
  // use the same broker and the real on-disk lease ledger.
  const desktop = new UnsharedDesktop('macos');
  Object.assign(desktop, { sessionStatus: async () => ({ state: 'available', session_id: 'login', session_generation: '1' }) });
  const click = vi.spyOn(desktop, 'pointerAction');
  const screenshot = vi.spyOn(desktop, 'screenshot');
  const ctx: AppContext = {
    config: { ...defaults('neb'), backend: 'macos', sharedAssets: ['desktop'], exec: false, tokenFile: join(dir, 'token') },
    desktop, log: pino({ level: 'silent' }), token: 'owner', version: 'test', a11y: null, ptyAvailable: false,
  };
  function localConnector() {
    const runtime = createNebRuntime(ctx, stateFile);
    ctx.broker = runtime.broker;
    return new DeviceConnector({ stateFile, runtime });
  }
  let connector = localConnector();
  const app = await buildServer(ctx);
  const server = buildMcp(ctx, () => ({ id: 'local', kind: 'agent' }));
  const client = new Client({ name: 'test', version: '1' });
  onTestFinished(async () => {
    await Promise.all([app.close(), client.close(), server.close()]);
    await connector.stop();
    await desktop.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await connector.start();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);

  async function expectFailure(via: Transport, name: 'click' | 'screenshot', reason: Reason) {
    const coordinates = { x: 1, y: 2 };
    if (via === 'HTTP') {
      const response = await app.inject({
        headers: { authorization: 'Bearer owner' },
        ...(name === 'click'
          ? { method: 'POST', url: '/api/v1/input/pointer', payload: { action: 'click', ...coordinates } }
          : { method: 'GET', url: '/api/v1/screenshot' }),
      });
      expect(response.statusCode).toBe(REASON_STATUS[reason]);
      expect(response.json().error.reason).toBe(reason);
    } else {
      const result = await client.callTool({ name, arguments: name === 'click' ? coordinates : {} });
      expect(result.isError).toBe(true);
      const [message] = result.content as { text: string }[];
      expect(JSON.parse(message.text).error.reason).toBe(reason);
    }
  }

  let id = 0;
  const acquire = () => ctx.broker!.handle({
    type: 'request', action: 'acquire', caller_id: 'another-agent', id: 'acquire-' + ++id, ttl_ms: 30_000,
  }, vi.fn());
  async function checkLedger(uncertain: boolean) {
    expect(ctx.broker!.coordination()).toEqual({ completion_unknown: uncertain });
    const ledger = JSON.parse(await readFile(stateFile + '.lease.json', 'utf8'));
    expect(ledger).toMatchObject({ pending: [], uncertain });
  }
  return {
    click, screenshot, expectFailure, acquire, checkLedger,
    async restart() {
      await connector.stop();
      connector = localConnector();
      await connector.start();
    },
  };
}

describe.each(['HTTP', 'MCP'] as const)('direct %s desktop completion', via => {
  it('keeps local and remote control blocked across restart after a lost input acknowledgement', async () => {
    const f = await fixture();
    f.click.mockImplementationOnce(async () => {
      await Promise.resolve();
      markDesktopDispatch();
      throw new Error('lost input acknowledgement');
    });
    await f.expectFailure(via, 'click', 'internal');
    for (const restart of [false, true]) {
      if (restart) await f.restart();
      await f.checkLedger(true);
      await f.expectFailure('HTTP', 'click', 'permission_denied');
      await f.expectFailure('MCP', 'click', 'permission_denied');
      await expect(f.acquire()).rejects.toMatchObject({ reason: 'permission_denied' });
      expect(f.click).toHaveBeenCalledOnce();
    }
  });

  it('clears the reservation after a rejected input or a failed read', async () => {
    const f = await fixture();
    f.click.mockRejectedValueOnce(new ApiError('stale_geometry', 'stale screenshot'));
    await f.expectFailure(via, 'click', 'stale_geometry');
    expect(f.click).toHaveBeenCalledOnce();
    await f.checkLedger(false);
    f.screenshot.mockRejectedValueOnce(new Error('capture failed'));
    await f.expectFailure(via, 'screenshot', 'internal');
    expect(f.screenshot).toHaveBeenCalledOnce();
    await f.checkLedger(false);
    await expect(f.acquire()).resolves.toMatchObject({ owner: 'another-agent' });
  });
});
