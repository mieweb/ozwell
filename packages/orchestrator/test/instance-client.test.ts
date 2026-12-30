import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_FRAME_BYTES } from '../../neb/src/device/protocol.ts';
import { InstanceClient } from '../src/instance-client.ts';

const minute = 60_000;
const result = () => Response.json({ jsonrpc: '2.0', result: { content: [] } });

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const wait = new Promise<Response>(r => { resolve = r; });
  return { wait, resolve };
}

describe('InstanceClient session lifetime', () => {
  let client: InstanceClient;
  let calls: string[], deleted: string[], opened: string[];
  let acknowledge: () => Response;
  let respond: (name: string, session: string) => Response | Promise<Response>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    calls = []; deleted = []; opened = [];
    respond = result;
    acknowledge = () => new Response(null, { status: 202 });
    vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
      const headers = new Headers(request.headers);
      const session = headers.get('mcp-session-id')!;
      if (request.method === 'DELETE') {
        deleted.push(session);
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(request.body));
      if (body.method === 'initialize') {
        opened.push(headers.get('authorization')!);
        if (headers.get('authorization') === 'Bearer invalid') return new Response(null, { status: 401 });
        return Response.json({ result: { protocolVersion: '2025-06-18' } }, { headers: { 'mcp-session-id': 's' + opened.length } });
      }
      if (body.method === 'notifications/initialized') return acknowledge();
      calls.push(session);
      return respond(body.params.name, session);
    });
    client = new InstanceClient();
  });

  afterEach(async () => {
    client.close();
    await vi.advanceTimersByTimeAsync(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const call = (name: string, token = 'token') => client.callTool('key', 'http://instance', token, 'agent', name, {});

  it.each(['application/json', 'text/event-stream'])('cancels oversized %s responses without accepting a valid prefix or retrying', async type => {
    const message = '{"result":{"content":[{"type":"text","text":"é"}]}}';
    const prefix = Buffer.from(type === 'application/json' ? message : `data: ${message}\n\n`);
    const cancel = vi.fn();
    respond = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(prefix);
        controller.enqueue(Buffer.alloc(MAX_FRAME_BYTES - prefix.length, 0x20));
        controller.enqueue(Buffer.from(' ')); // Only the last byte exceeds the limit.
      },
      pull(controller) { controller.close(); },
      cancel,
    }, { highWaterMark: 0 }), {
      headers: type === 'application/json' ? { 'content-type': type, 'content-length': '1' } : { 'content-type': type },
    });
    await expect(call('click')).rejects.toMatchObject({ reason: 'limit_exceeded', unreachable: false });
    expect(cancel).toHaveBeenCalledOnce();
    expect(calls).toEqual(['s1']);
  });

  it('accepts an SSE tool result exactly at the response byte limit', async () => {
    const message = Buffer.from('data: {"result":{"content":[]}}\n\n');
    respond = () => new Response(Buffer.concat([message, Buffer.alloc(MAX_FRAME_BYTES - message.length, 0x20)]),
      { headers: { 'content-type': 'text/event-stream' } });
    await expect(call('screenshot')).resolves.toEqual({ content: [] });
  });

  it('keeps a shared session until five idle minutes after the final response body completes', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const slow = new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }));
    respond = name => name === 'run_command' ? slow : result();
    const running = call('run_command');
    await call('first');
    expect(calls).toEqual(['s1', 's1']);

    await vi.advanceTimersByTimeAsync(6 * minute);
    expect(deleted).toEqual([]);
    await call('second');
    expect(calls).toEqual(['s1', 's1', 's1']);
    await vi.advanceTimersByTimeAsync(3 * minute);
    body.enqueue(new TextEncoder().encode('{"result":{"content":[]}}'));
    body.close();
    await running;
    await vi.advanceTimersByTimeAsync(4 * minute);
    expect(deleted).toEqual([]);
    await vi.advanceTimersByTimeAsync(minute);
    expect(deleted).toEqual(['s1']);
    await call('after_idle');
    expect(calls.at(-1)).toBe('s2');
  });

  it('releases failed calls and starts the idle clock when they settle', async () => {
    const pending = pendingResponse();
    respond = () => pending.wait;
    const failed = call('run_command');
    await vi.advanceTimersByTimeAsync(6 * minute);
    expect(deleted).toEqual([]);
    pending.resolve(new Response(null, { status: 500 }));
    await expect(failed).rejects.toThrow('HTTP 500');
    await vi.advanceTimersByTimeAsync(4 * minute);
    expect(deleted).toEqual([]);
    await vi.advanceTimersByTimeAsync(minute);
    expect(deleted).toEqual(['s1']);
  });

  it('defers cleanup on close and prevents a late session error from reopening the client', async () => {
    const pending = pendingResponse();
    respond = () => pending.wait;
    const running = call('run_command');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['s1']);
    client.close();
    await vi.advanceTimersByTimeAsync(6 * minute);
    expect(deleted).toEqual([]);
    pending.resolve(new Response(null, { status: 404 }));
    await expect(running).rejects.toMatchObject({ reason: 'target_unavailable' });
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toEqual(['Bearer token']);
    expect(deleted).toEqual(['s1']);
  });

  it.each([401, 404])('keeps a replacement session when an old call returns HTTP %s', async status => {
    const pending = pendingResponse();
    respond = name => name === 'old' ? pending.wait : result();
    const old = call('old');
    await vi.advanceTimersByTimeAsync(0);
    await call('new', 'rotated');
    expect(deleted).toEqual([]);
    pending.resolve(new Response(null, { status }));
    await expect(old).rejects.toMatchObject({ reason: status === 401 ? 'unauthenticated' : 'target_unavailable' });
    await call('again', 'rotated');
    expect(calls).toEqual(['s1', 's2', 's2']);
    expect(opened).toEqual(['Bearer token', 'Bearer rotated']);
    expect(deleted).toEqual(['s1']);
  });

  it('re-initializes a lost session once and waits for other calls before retiring it', async () => {
    const pending = pendingResponse();
    respond = (name, session) => name === 'long' ? pending.wait
      : session === 's1' ? new Response(null, { status: 404 }) : result();
    const long = call('long');
    await call('retry');
    expect(calls).toEqual(['s1', 's1', 's2']);
    expect(deleted).toEqual([]);
    pending.resolve(result());
    await long;
    await call('again');
    expect(deleted).toEqual(['s1']);
    expect(calls.at(-1)).toBe('s2');
  });

  it.each([401, 500, 'disconnect'])('deletes an allocated session if notifications/initialized fails (%s)', async failure => {
    acknowledge = () => {
      if (typeof failure === 'string') throw new Error(failure);
      return new Response(null, { status: failure });
    };
    const failed = await Promise.allSettled([call('one'), call('two')]);
    for (const result of failed) {
      expect(result).toMatchObject({ status: 'rejected', reason: { reason: failure === 401 ? 'unauthenticated' : 'target_unavailable' } });
    }
    expect(calls).toEqual([]);
    expect(deleted).toEqual(['s1']);
    acknowledge = () => new Response(null, { status: 202 });
    await call('retry');
    expect(calls).toEqual(['s2']);
  });

  it('removes failed handshakes without leaving a cached error', async () => {
    await expect(call('one', 'invalid')).rejects.toMatchObject({ reason: 'unauthenticated' });
    await expect(call('two', 'invalid')).rejects.toMatchObject({ reason: 'unauthenticated' });
    expect(opened).toHaveLength(2);
    expect(calls).toEqual([]);
    expect(deleted).toEqual([]);
  });
});
