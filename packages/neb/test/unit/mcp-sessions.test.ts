import { request, type IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaults } from '../../src/config.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';
import { buildServer } from '../../src/server.js';

const protocol = '2025-06-18';
const initialize = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'session-test', version: '1' } },
};
const getSession = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_session', arguments: {} } };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(close => close()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

function blockSessionProbe(desktop: UnsharedDesktop) {
  const entered = gate(), resume = gate();
  const probe = desktop.sessionStatus.bind(desktop);
  vi.spyOn(desktop, 'sessionStatus').mockImplementationOnce(async () => {
    entered.release();
    await resume.waiting;
    return probe();
  });
  return { entered: entered.waiting, resume: resume.release };
}

async function fixture() {
  const desktop = new UnsharedDesktop('macos');
  const app = await buildServer({
    config: { ...defaults('neb'), sharedAssets: ['desktop'], exec: false }, desktop, ptyAvailable: false,
    a11y: null, log: pino({ level: 'silent' }), token: 'session-test', version: 'test', updater: null, browser: null,
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 }) + '/mcp';
  cleanup.push(async () => { await app.close(); await desktop.stop(); });

  // Drive the SDK server over the wire without a client-side session cache,
  // automatic reconnection or a long-lived GET stream keeping a session busy.
  const raw = (body: object | null | 'GET', session?: string, accept = true) => new Promise<IncomingMessage>((resolve, reject) => {
    const post = body && body !== 'GET';
    const req = request(url, {
      method: body === 'GET' ? 'GET' : body ? 'POST' : 'DELETE', agent: false,
      headers: {
        authorization: 'Bearer session-test',
        ...(accept && { accept: 'application/json, text/event-stream' }),
        ...(post && { 'content-type': 'application/json' }),
        ...(session && { 'mcp-session-id': session, 'mcp-protocol-version': protocol }),
      },
    }, resolve);
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('MCP test request timed out')));
    req.end(post ? JSON.stringify(body) : undefined);
  });
  const send = async (body: object | null, session?: string, accept = true) => {
    const res = await raw(body, session, accept);
    return { status: res.statusCode!, id: res.headers['mcp-session-id'] as string | undefined, body: await text(res) };
  };
  const open = async () => {
    const response = await send(initialize);
    expect(response.status, response.body).toBe(200);
    expect(response.id).toBeTruthy();
    expect((await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, response.id)).status).toBe(202);
    return response.id!;
  };
  const ping = (id: string) => send({ jsonrpc: '2.0', id: 3, method: 'ping' }, id);
  return { desktop, raw, send, open, ping };
}

describe('direct HTTP MCP sessions', () => {
  it('reserves capacity during initialization, isolates app limits, and frees a slot on DELETE without eviction', async () => {
    const { open, send, ping } = await fixture();
    const active = await Promise.all(Array.from({ length: 31 }, open));
    const entered = gate(), resume = gate();
    const connect = McpServer.prototype.connect;
    vi.spyOn(McpServer.prototype, 'connect').mockImplementationOnce(async function (this: McpServer, transport) {
      entered.release();
      await resume.waiting;
      return connect.call(this, transport);
    });
    const last = open();
    try {
      await entered.waiting;
      expect((await send(initialize)).status).toBe(429);
      expect((await ping(active[0])).status).toBe(200);
      const other = await fixture();
      expect(await other.open()).toBeTruthy();
    } finally { resume.release(); await last; }
    expect((await send(initialize)).status).toBe(429);
    expect((await send(null, active[0])).status).toBe(200);
    expect((await ping(active[0])).status).toBe(404);
    expect(await open()).toBeTruthy();
    expect((await send(initialize)).status).toBe(429);
    expect((await ping(active[1])).status).toBe(200);
  });

  it('releases the last slot after a malformed initialize or failed SDK connection', async () => {
    const { open, send } = await fixture();
    await Promise.all(Array.from({ length: 31 }, open));
    const malformed = await send({ ...initialize, params: {} });
    expect(malformed.status).toBe(400);
    expect(malformed.id).toBeUndefined();
    const notification = await send({ jsonrpc: '2.0', method: 'initialize', params: initialize.params });
    expect(notification.status).toBe(400);
    expect(notification.id).toBeUndefined();
    expect((await send(initialize, undefined, false)).status).toBe(406);
    vi.spyOn(McpServer.prototype, 'connect').mockRejectedValueOnce(new Error('initialization failed'));
    expect((await send(initialize)).status).toBe(500);
    expect(await open()).toBeTruthy();
    expect((await send(initialize)).status).toBe(429);
  });

  it('retains the slot after DELETE until the running tool settles, even after its response closes', async () => {
    const { desktop, open, send, ping } = await fixture();
    const [busy] = await Promise.all(Array.from({ length: 32 }, open));
    const { entered, resume } = blockSessionProbe(desktop);
    const call = send(getSession, busy);
    try {
      await entered;
      expect((await send(null, busy)).status).toBe(200);
      expect((await call).status).toBe(200);
      expect((await ping(busy)).status).toBe(404);
      expect((await send(initialize)).status).toBe(429);
    } finally { resume(); }
    expect(await open()).toBeTruthy();
    expect((await send(initialize)).status).toBe(429);
  });

  it('reaps an idle SSE stream while preserving a busy tool and starts its idle period at completion', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const { desktop, open, send, ping, raw } = await fixture();
    const idle = await open(), busy = await open();
    const events = await raw('GET', idle);
    events.resume();
    expect(events.statusCode).toBe(200);
    const { entered, resume } = blockSessionProbe(desktop);
    const call = send(getSession, busy);
    try {
      await entered;
      vi.advanceTimersByTime(31 * 60_000);
      expect((await ping(idle)).status).toBe(404);
      await vi.waitFor(() => expect(events.readableEnded).toBe(true));
    } finally { resume(); events.destroy(); }
    const completed = await call;
    expect(completed.status).toBe(200);
    expect(completed.body).toContain('"result"');
    vi.advanceTimersByTime(29 * 60_000);
    expect((await ping(busy)).status).toBe(200);
    vi.advanceTimersByTime(31 * 60_000);
    expect((await ping(busy)).status).toBe(404);
  });
});
