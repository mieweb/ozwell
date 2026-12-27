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
