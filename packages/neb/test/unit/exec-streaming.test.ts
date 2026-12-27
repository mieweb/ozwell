import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import type { FastifyInstance, FastifyReply } from 'fastify';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { defaults } from '../../src/config.js';
import { UnsharedDesktop } from '../../src/neb/unshared-desktop.js';
import { runCommand, type ExecResult } from '../../src/process/exec.js';
import { Jobs } from '../../src/process/jobs.js';
import { loadPty } from '../../src/process/pty.js';
import { streamCommand } from '../../src/routes/exec.js';
import { buildServer } from '../../src/server.js';

vi.mock('../../src/process/exec.js', async original => {
  const actual = await original<typeof import('../../src/process/exec.js')>();
  return { ...actual, runCommand: vi.fn(actual.runCommand) };
});
vi.mock('../../src/process/pty.js', () => ({ loadPty: vi.fn() }));

const desktop = new UnsharedDesktop('macos');
const headers = { authorization: 'Bearer test-stream' };
let app: FastifyInstance, base: string;
beforeAll(async () => {
  app = await buildServer({
    config: { ...defaults('neb'), sharedAssets: ['shell'], exec: true }, desktop, ptyAvailable: true,
    a11y: null, log: pino({ level: 'silent' }), version: 'test', token: 'test-stream', updater: null, browser: null,
  });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => { await app.close(); await desktop.stop(); });
beforeEach(() => { vi.clearAllMocks(); });

const post = (script: string) => new Promise<IncomingMessage>((resolve, reject) => {
  // No shared HTTP pool or replacement sockets after deliberately cutting a stream.
  const req = request(base + '/api/v1/exec?stream=1', {
    method: 'POST', agent: false, headers: { ...headers, 'content-type': 'application/json' },
  }, resolve);
  req.once('error', reject);
  req.end(JSON.stringify({ cmd: process.execPath, args: ['-e', script], timeout_ms: 5000 }));
});
const result: ExecResult = { stdout: '', stderr: '', exit_code: 0, signal: null, timed_out: false, truncated: false, duration_ms: 10 };
const response = (write: (chunk: Buffer, encoding: string, done: (error?: Error | null) => void) => void) =>
  Object.assign(new Writable({ highWaterMark: 32 * 1024, write }), { writeHead: vi.fn() }) as unknown as FastifyReply['raw'];

describe('command argument validation', () => {
  it.each([
    { mode: 'immediate', query: '', options: {} },
    { mode: 'streamed', query: '?stream=1', options: {} },
    { mode: 'background', query: '', options: { wait_ms: 0 } },
  ])('rejects ambiguous $mode shell commands before dispatch', async ({ query, options }) => {
    const start = vi.spyOn(Jobs.prototype, 'start').mockRejectedValue(new Error('unexpected job'));
    vi.mocked(runCommand).mockResolvedValue(result);
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/exec' + query, headers,
        payload: { cmd: 'echo', shell: true, args: ['must not disappear'], ...options },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { reason: 'invalid_request', message: expect.stringContaining('args') } });
      expect(runCommand).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      vi.mocked(runCommand).mockReset();
    }
  });
});

describe('live command NDJSON', () => {
  it('continues a delayed command after the complete POST body has arrived', async () => {
    const res = await post("setTimeout(() => process.stdout.write('ready'), 100)");
    expect(res.headers['content-type']).toBe('application/x-ndjson');
    const lines = (await text(res)).trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toMatchObject([{ stream: 'stdout', data: 'ready' }, { exit: { stdout: 'ready', exit_code: 0 } }]);
    expect(vi.mocked(runCommand).mock.calls[0][3]?.aborted).toBe(false);
  });

  it('aborts a running command when the response reader disconnects', async () => {
    const res = await post("process.stdout.write('started'); setInterval(() => {}, 1000)");
    await once(res, 'data');
    res.destroy();
    const run = vi.mocked(runCommand).mock;
    await vi.waitFor(() => expect(run.calls[0][3]?.aborted).toBe(true));
    await expect(run.results[0].value).resolves.toMatchObject({ timed_out: false });
  }, 10_000);

  it('drops a stalled client at the byte limit and suppresses late output and terminal errors', async () => {
    const res = response(() => { /* blocked socket */ });
    const write = vi.spyOn(res, 'write');
    const end = vi.spyOn(res, 'end');
    vi.mocked(runCommand).mockImplementationOnce(async (_req, _display, emit) => {
      const data = 'é'.repeat(256 * 1024);
      emit!({ stream: 'stdout', data });
      emit!({ stream: 'stderr', data });
      emit!({ stream: 'stdout', data: 'late' });
      emit!({ exit: result });
      throw new Error('late failure');
    });
    await streamCommand(res, { cmd: 'fixture' });
    expect(res.destroyed).toBe(true);
    expect(vi.mocked(runCommand).mock.calls[0][3]?.aborted).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    expect(end).not.toHaveBeenCalled();
  });

  it('drains large healthy terminal results in bounded pieces and removes listeners', async () => {
    const output = { ...result, stdout: '漢字😀'.repeat(120_000) };
    vi.mocked(runCommand).mockResolvedValueOnce(output);
    const parts: Buffer[] = [];
    let queued = 0;
    const res = response((chunk, _encoding, done) => {
      parts.push(chunk);
      queued = Math.max(queued, res.writableLength);
      setImmediate(done);
    });
    await streamCommand(res, { cmd: 'fixture' });
    expect(queued).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(Buffer.concat(parts).toString('utf8'))).toEqual({ exit: output });
    expect(res.writableFinished).toBe(true);
    for (const event of ['error', 'close', 'drain', 'finish']) expect(res.listenerCount(event), event).toBe(0);
  });

  it('handles a late write error while end is still flushing', async () => {
    vi.mocked(runCommand).mockResolvedValueOnce(result);
    const res = response((_chunk, _encoding, done) => setImmediate(() => done(new Error('closed'))));
    await streamCommand(res, { cmd: 'fixture' });
    expect(res.destroyed).toBe(true);
    expect(res.listenerCount('drain')).toBe(0);
  });

  it('stops waiting for a stalled result and cleans up the drain listener and timer', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(runCommand).mockResolvedValueOnce({ ...result, stdout: 'x'.repeat(128 * 1024) });
      const res = response(() => { /* never drains */ });
      const streaming = streamCommand(res, { cmd: 'fixture' });
      await vi.advanceTimersByTimeAsync(30_001);
      await streaming;
      expect(res.destroyed).toBe(true);
      expect(res.listenerCount('drain')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe('PTY WebSocket output', () => {
  it('rejects an unrelated browser origin before opening a cookie-authenticated terminal', async () => {
    await expect(app.injectWS('/api/v1/pty', { headers: {
      host: 'localhost:2069', origin: 'http://localhost:8083', cookie: 'ozwell_neb_token=test-stream',
    } })).rejects.toThrow('Unexpected server response: 403');
    expect(loadPty).not.toHaveBeenCalled();
  });

  async function connect() {
    const client = new WebSocket(base.replace(/^http/, 'ws') + '/api/v1/pty', { headers });
    await once(client, 'open');
    return client;
  }
  function terminal() {
    let data!: (value: string) => void, exit!: (event: { exitCode: number }) => void;
    const dispose = vi.fn();
    const term = {
      kill: vi.fn(), write: vi.fn(), resize: vi.fn(),
      onData: (cb: typeof data) => { data = cb; return { dispose }; },
      onExit: (cb: typeof exit) => { exit = cb; return { dispose }; },
    };
    const spawn = vi.fn(() => term);
    return { spawn, term, dispose, emit: (value: string) => data(value), finish: () => exit({ exitCode: 0 }) };
  }

  it('skips spawning a terminal if the connection closed while the binding loaded', async () => {
    const t = terminal();
    let loaded!: (pty: typeof t) => void;
    vi.mocked(loadPty).mockReturnValueOnce(new Promise(resolve => { loaded = resolve; }));
    const client = await connect();
    const [server] = app.websocketServer.clients;
    const closed = once(server, 'close');
    client.close();
    await closed;
    loaded(t);
    await new Promise(resolve => setImmediate(resolve));
    expect(t.spawn).not.toHaveBeenCalled();
  });

  it('counts queued bytes plus the next frame, kills once, and ignores late callbacks', async () => {
    const t = terminal();
    vi.mocked(loadPty).mockResolvedValueOnce(t);
    const client = await connect();
    try {
      await vi.waitFor(() => expect(t.spawn).toHaveBeenCalledOnce());
      const [server] = app.websocketServer.clients;
      const send = vi.spyOn(server, 'send');
      const disconnect = vi.spyOn(server, 'terminate');
      const closed = once(server, 'close');
      Object.defineProperty(server, 'bufferedAmount', { value: (1 << 20) - 3 });
      t.emit('😀');
      t.emit('late');
      t.finish();
      server.emit('message', Buffer.from('late input'), false);
      await closed;
      expect(t.term.kill).toHaveBeenCalledOnce();
      expect(t.dispose).toHaveBeenCalledTimes(2);
      expect(t.term.write).not.toHaveBeenCalled();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    } finally { client.terminate(); }
  });

  it('delivers healthy terminal output and a single normal exit without killing again', async () => {
    const t = terminal();
    vi.mocked(loadPty).mockResolvedValueOnce(t);
    const client = await connect();
    try {
      await vi.waitFor(() => expect(t.spawn).toHaveBeenCalledOnce());
      const frames: string[] = [];
      client.on('message', value => frames.push(value.toString()));
      const closed = once(client, 'close');
      t.emit('ready'); t.finish(); t.emit('late');
      await closed;
      expect(frames).toEqual(['ready', '{"exit":0}']);
      expect(t.term.kill).not.toHaveBeenCalled();
      expect(t.dispose).toHaveBeenCalledTimes(2);
    } finally { client.terminate(); }
  });
});
