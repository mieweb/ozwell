import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { defaults } from '../../src/config.js';
import { DeviceConnector, type ConnectorRuntime } from '../../src/device/connector.js';
import { MAX_FRAME_BYTES } from '../../src/device/protocol.js';
import { createNebRuntime } from '../../src/device/runtime.js';
import type { AppContext } from '../../src/server.js';

let runtime: ConnectorRuntime | undefined;
afterEach(async () => {
  await runtime?.close?.();
  runtime = undefined;
  vi.restoreAllMocks();
});

function fixture() {
  const ctx = {
    config: { ...defaults(), service: 'neb', sharedAssets: [], exec: false },
    desktop: { kind: 'x11', displayName: 'unshared' },
    log: { info: vi.fn() }, version: 'test',
  } as unknown as AppContext;
  runtime = createNebRuntime(ctx, 'unused');
  return runtime;
}

describe('device runtime MCP client pool', () => {
  it('does not reopen the inventory transport when a heartbeat finishes after shutdown', async () => {
    const r = fixture();
    const connect = vi.spyOn(Client.prototype, 'connect');
    const status = r.status();
    const closed = r.close?.();
    await expect(status).rejects.toThrow('Device runtime is closed');
    await closed;
    expect(connect).not.toHaveBeenCalled();
    await expect(r.status()).resolves.toMatchObject({ tools: ['get_session'] });
    expect(connect).toHaveBeenCalledOnce();
  });

  it('retires idle callers while preserving a shared client until all of its calls settle', async () => {
    const r = fixture();
    let finish!: () => void;
    const calls = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(() =>
      new Promise<{ content: [] }>(resolve => { finish = () => resolve({ content: [] }); }));
    const close = vi.spyOn(Client.prototype, 'close');
    const held = r.call('get_session', {}, 'busy');
    await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
    const busyClient = calls.mock.contexts[0];
    await r.call('get_session', {}, 'busy');
    for (let i = 0; i < 35; i++) await r.call('get_session', {}, 'caller-' + i);
    expect(close).toHaveBeenCalledTimes(4);
    expect(close.mock.contexts).not.toContain(busyClient);
    finish();
    await expect(held).resolves.toEqual({ content: [] });
    await r.call('get_session', {}, 'another');
    expect(close.mock.contexts).toContain(busyClient);
  });

  it('keeps inventory separate from 32 active callers and admits new work once a slot is idle', async () => {
    const r = fixture();
    let finish!: () => void;
    const held = new Promise<{ content: [] }>(resolve => { finish = () => resolve({ content: [] }); });
    const calls = vi.spyOn(Client.prototype, 'callTool').mockReturnValue(held);
    await r.status();
    const active = Array.from({ length: 32 }, (_, i) => r.call('get_session', {}, 'caller-' + i));
    await expect(r.call('get_session', {}, 'extra')).rejects.toThrow('Maximum active');
    await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(32));
    await expect(r.status()).resolves.toMatchObject({ tools: ['get_session'] });
    finish();
    await Promise.all(active);
    await expect(r.call('get_session', {}, 'extra')).resolves.toEqual({ content: [] });
  });

  it('closes a failed initialization and lets the same caller reconnect', async () => {
    const r = fixture();
    const connect = vi.spyOn(Client.prototype, 'connect').mockRejectedValueOnce(new Error('init failed'));
    const close = vi.spyOn(Client.prototype, 'close');
    await expect(r.call('get_session', {}, 'a')).rejects.toThrow('init failed');
    expect(close).toHaveBeenCalledOnce();
    await expect(r.call('get_session', {}, 'a')).resolves.toHaveProperty('content');
    expect(connect).toHaveBeenCalledTimes(2);
  });
});

it('bounds the queued bytes plus the serialized outgoing frame', () => {
  const frame = { type: 'result', id: 'example', result: '🎨' };
  const data = JSON.stringify(frame);
  const send = vi.fn();
  const socket = { bufferedAmount: MAX_FRAME_BYTES - Buffer.byteLength(data), send };
  const write = () => DeviceConnector.prototype['send'](socket as unknown as WebSocket, frame);
  write();
  expect(send).toHaveBeenCalledExactlyOnceWith(data);
  socket.bufferedAmount++;
  expect(write).toThrow('channel buffer');
  expect(send).toHaveBeenCalledOnce();
});

it('reports unknown completion when a tool result cannot fit without rerunning it', async () => {
  const r = fixture();
  const call = vi.spyOn(r, 'call').mockResolvedValue('x'.repeat(2048));
  const connector = new DeviceConnector({ url: 'http://localhost', stateFile: 'unused', runtime: r });
  const send = vi.fn();
  const socket = { readyState: 1, bufferedAmount: MAX_FRAME_BYTES - 1024, send } as unknown as WebSocket;
  connector['socket'] = socket;
  const request = { type: 'request', action: 'call', name: 'get_session', id: 'id', caller_id: 'a', arguments: {} } as const;
  await connector['respond'](socket, request);
  expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ id: 'id', error: { reason: 'completion_unknown' } });
  await connector['respond'](socket, request);
  expect(call).toHaveBeenCalledOnce();
});
