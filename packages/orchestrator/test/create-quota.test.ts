import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDeviceServer } from '../src/device-server.ts';
import { InstanceClient } from '../src/instance-client.ts';
import { generateId, type Computer, type Provider } from '../src/providers/types.ts';
import { buildServer } from '../src/server.ts';

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

async function fixture() {
  const all = new Map<string, Computer>();
  const provider: Provider = {
    scheme: 'memory',
    async list(owner) { return [...all.values()].filter(c => c.owner === owner); },
    async listAll() { return [...all.values()]; },
    async get(id) { return all.get(id) ?? null; },
    async create({ owner, id = generateId() }) {
      const computer = { id, owner: owner.id, status: 'running', stopped: false };
      all.set(id, computer);
      return computer;
    },
    async start(id) { return Object.assign(all.get(id)!, { status: 'running', stopped: false }); },
    async destroy(id) { all.delete(id); },
  };
  const deps = { provider, version: 'test', maxInstances: 1, readyTimeoutMs: 0, catalog: [] };
  const plain = await buildServer({ ...deps, client: new InstanceClient(), psk: 'test' });
  apps.push(plain);
  const managed = await buildDeviceServer({
    token: 'test', version: 'test', databasePath: ':memory:', publicUrl: 'https://example.test',
    legacy: { ...deps, client: new InstanceClient() },
  });
  apps.push(managed.app);
  await Promise.all([plain.ready(), managed.app.ready()]);
  return { provider, plain, managed: managed.app };
}

// Every call dispatches a separate stateless HTTP/MCP request.
async function call(app: FastifyInstance, owner: string, agent: string, instanceId?: string) {
  const response = await app.inject({
    method: 'POST', url: '/mcp',
    headers: { authorization: 'Bearer test', accept: 'application/json, text/event-stream',
      'x-ozwell-user-id': owner, 'x-ozwell-agent-name': agent },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: instanceId
      ? { name: 'start_computer', arguments: { instance_id: instanceId } }
      : { name: 'create_computer', arguments: {} } },
  });
  expect(response.statusCode).toBe(200);
  const data = response.body.split('\n').find(line => line.startsWith('data:'))!;
  return JSON.parse(JSON.parse(data.slice(5)).result.content[0].text);
}

describe('per-owner create admission', () => {
  it('holds quota through provisioning across HTTP modes, without blocking other owners or waiting for readiness', async () => {
    const { provider, plain, managed } = await fixture();
    const creating = gate(), provision = gate(), polling = gate(), ready = gate();
    const create = provider.create, get = provider.get;
    const creates = vi.spyOn(provider, 'create').mockImplementationOnce(async options => {
      creating.open();
      await provision.wait;
      return create(options);
    });
    vi.spyOn(provider, 'get').mockImplementation(async id => {
      const c = await get(id);
      if (c?.owner === 'alice') { polling.open(); await ready.wait; }
      return c;
    });
    try {
      const first = call(managed, 'alice', 'first');
      await creating.wait;
      const queued = [call(plain, 'alice', 'second'), call(managed, 'alice', 'third')];
      await expect(call(plain, 'bob', 'first')).resolves.toHaveProperty('instance_id');
      expect(creates).toHaveBeenCalledTimes(2); // Alice and Bob
      provision.open();
      await polling.wait;
      const [computer] = await provider.list('alice');
      for (const result of await Promise.all(queued)) {
        expect(result).toMatchObject({ error: { reason: 'quota_exceeded' }, computers: [{ instance_id: computer.id }] });
      }
      ready.open();
      await expect(first).resolves.toMatchObject({ instance_id: computer.id });
      expect(creates).toHaveBeenCalledTimes(2);
    } finally {
      provision.open();
      ready.open();
    }
  });

  it.each(['list', 'create'] as const)('releases queued requests after a failed provider %s', async method => {
    const { provider, plain, managed } = await fixture();
    const started = gate(), fail = gate();
    vi.spyOn(provider, method).mockImplementationOnce(async () => {
      started.open();
      await fail.wait;
      throw new Error('provider failed');
    });
    const first = call(managed, 'alice', 'first');
    await started.wait;
    const next = call(plain, 'alice', 'second');
    fail.open();
    await expect(first).resolves.toMatchObject({ error: { reason: 'internal' } });
    await expect(next).resolves.toHaveProperty('instance_id');
    expect(await provider.list('alice')).toHaveLength(1);
  });

  it('counts a stopped computer left by a failed create and permits starting it at quota', async () => {
    const { provider, plain } = await fixture();
    const create = provider.create;
    vi.spyOn(provider, 'create').mockImplementationOnce(async options => {
      Object.assign(await create(options), { stopped: true, status: 'exited' });
      throw new Error('provider failed after allocation');
    });
    await expect(call(plain, 'alice', 'first')).resolves.toMatchObject({ error: { reason: 'internal' } });
    const [computer] = await provider.list('alice');
    await expect(call(plain, 'alice', 'second')).resolves.toMatchObject({ error: { reason: 'quota_exceeded' } });
    await expect(call(plain, 'alice', 'second', computer.id)).resolves.toMatchObject({ instance_id: computer.id, stopped: false });
    expect(provider.create).toHaveBeenCalledOnce();
  });
});

describe('per-instance start admission', () => {
  const stopped = async (provider: Provider, owner: string, id?: string) =>
    Object.assign(await provider.create({ owner: { id: owner }, id }), { stopped: true, status: 'exited' });

  it('shares a provider start across HTTP modes while unrelated instances proceed independently', async () => {
    const { provider, plain, managed } = await fixture();
    const a = await stopped(provider, 'alice'), b = await stopped(provider, 'bob');
    const starting = gate(), finish = gate();
    const start = provider.start;
    const starts = vi.spyOn(provider, 'start').mockImplementationOnce(async id => {
      starting.open();
      await finish.wait;
      return start(id);
    });
    try {
      const first = call(plain, 'alice', 'first', a.id);
      await starting.wait;
      const second = call(managed, 'alice', 'second', a.id);
      await expect(call(plain, 'bob', 'other', b.id)).resolves.toMatchObject({ instance_id: b.id, stopped: false });
      expect(starts.mock.calls).toEqual([[a.id], [b.id]]);
      finish.open();
      for (const result of await Promise.all([first, second])) expect(result).toMatchObject({ instance_id: a.id, stopped: false });
      expect(starts).toHaveBeenCalledTimes(2);
    } finally { finish.open(); }
  });

  it('keeps a start shared while the provider still reports stopped during boot', async () => {
    const { provider, plain, managed } = await fixture();
    const computer = await stopped(provider, 'alice');
    const polling = gate(), finish = gate();
    const get = provider.get;
    const gets = vi.spyOn(provider, 'get');
    const starts = vi.spyOn(provider, 'start').mockImplementationOnce(async () => {
      gets.mockImplementationOnce(async id => {
        polling.open();
        await finish.wait;
        return get(id);
      });
      return computer;
    });
    try {
      const first = call(managed, 'alice', 'first', computer.id);
      await polling.wait;
      const second = call(plain, 'alice', 'second', computer.id);
      await vi.waitFor(() => expect(gets).toHaveBeenCalledTimes(4));
      Object.assign(computer, { stopped: false, status: 'running' });
      finish.open();
      for (const result of await Promise.all([first, second])) expect(result.stopped).toBe(false);
      expect(starts).toHaveBeenCalledOnce();
    } finally { finish.open(); }
  });

  it('checks ownership and stopped state again before issuing a start', async () => {
    const { provider, plain } = await fixture();
    const computer = await provider.create({ owner: { id: 'alice' } });
    const stale = { ...computer, stopped: true, status: 'exited' };
    const starts = vi.spyOn(provider, 'start');
    const gets = vi.spyOn(provider, 'get').mockResolvedValueOnce(stale);
    await expect(call(plain, 'alice', 'first', computer.id)).resolves.toMatchObject({ instance_id: computer.id, stopped: false });
    gets.mockResolvedValueOnce(stale).mockResolvedValueOnce({ ...stale, owner: 'bob' });
    await expect(call(plain, 'alice', 'second', computer.id)).resolves.toMatchObject({ error: { reason: 'target_unavailable' } });
    expect(starts).not.toHaveBeenCalled();
  });

  it('shares failures only with the admitted owner and lets the new owner retry after settlement', async () => {
    const { provider, plain, managed } = await fixture();
    const { id } = await stopped(provider, 'alice');
    const starting = gate(), fail = gate();
    const gets = vi.spyOn(provider, 'get');
    const starts = vi.spyOn(provider, 'start').mockImplementationOnce(async () => {
      starting.open();
      await fail.wait;
      throw new Error('alice-specific failure');
    });
    try {
      const first = call(plain, 'alice', 'first', id);
      await starting.wait;
      const second = call(managed, 'alice', 'second', id);
      await vi.waitFor(() => expect(gets).toHaveBeenCalledTimes(3));
      await stopped(provider, 'bob', id);
      const other = call(plain, 'bob', 'other', id);
      await vi.waitFor(() => expect(gets).toHaveBeenCalledTimes(4));
      fail.open();
      for (const result of await Promise.all([first, second])) expect(result.error.message).toBe('alice-specific failure');
      await expect(other).resolves.toMatchObject({ error: { reason: 'target_unavailable' } });
      expect(starts).toHaveBeenCalledOnce();
      await expect(call(managed, 'bob', 'retry', id)).resolves.toMatchObject({ instance_id: id, stopped: false });
      expect(starts).toHaveBeenCalledTimes(2);
    } finally { fail.open(); }
  });
});
