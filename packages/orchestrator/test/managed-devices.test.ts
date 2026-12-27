import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ComputerCache } from '../src/computer-cache.ts';
import { buildDeviceServer } from '../src/device-server.ts';
import { DeviceStore } from '../src/device-store.ts';
import { InstanceClient, InstanceError } from '../src/instance-client.ts';
import { createManagedComputer } from '../src/managed-provider.ts';
import type { Computer, CreateOptions, Provider } from '../src/providers/types.ts';

const publicKey = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();

function provider(create: (opts: CreateOptions) => Promise<Computer>): Provider {
  return { scheme: 'test', list: vi.fn(), listAll: vi.fn(), get: vi.fn(), create, start: vi.fn(), destroy: vi.fn() };
}

describe('managed desktop enrollment', () => {
  it('validates the requested hostname label before reserving an invitation or calling the provider', async () => {
    const store = new DeviceStore(':memory:');
    const reserve = vi.spyOn(store, 'issueManagedEnrollment');
    const plugin = provider(vi.fn());
    try {
      await expect(createManagedComputer(plugin, { owner: { id: 'owner' }, id: 'vm-' }, store, 'https://example.test')).rejects.toThrow(/DNS label/);
      expect(reserve).not.toHaveBeenCalled();
      expect(plugin.create).not.toHaveBeenCalled();
    } finally { store.close(); }
  });

  it.each(['pending', 'enrolled', 'missing fence'])('rechecks managed routing after a stale direct call (%s)', async state => {
    const old = { id: 'vm', owner: 'alice', status: 'running', stopped: false, internalUrl: 'https://old.test', token: 'old' };
    const cache = new ComputerCache();
    cache.set(old);
    const plugin = provider(vi.fn());
    vi.mocked(plugin.get).mockResolvedValue({ ...old, internalUrl: 'https://replacement.test', token: 'new' });
    const client = new InstanceClient();
    const { app, store, hub } = await buildDeviceServer({
      token: 'test', version: 'test', databasePath: ':memory:', publicUrl: 'https://example.test',
      legacy: { provider: plugin, client, cache, version: 'test', catalog: [{ name: 'click', inputSchema: { type: 'object' } }] },
    });
    try {
      const request = vi.spyOn(hub, 'request');
      let device: string | undefined;
      const direct = vi.spyOn(client, 'callTool').mockResolvedValue({ content: [] }).mockImplementationOnce(async () => {
        // A new allocation reuses the ID while the old connection is failing.
        const token = store.issueManagedEnrollment(old.owner, old.id);
        if (state !== 'pending') device = store.enroll(token, publicKey(), 'replacement').device_id;
        throw new InstanceError('unauthenticated', 'old token rejected');
      });
      const response = await app.inject({
        method: 'POST', url: '/mcp',
        headers: { authorization: 'Bearer test', accept: 'application/json, text/event-stream',
          'x-ozwell-user-id': old.owner, 'x-ozwell-agent-name': 'helper' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'click', arguments: {
          instance_id: old.id, x: 5, lease_id: 'lease', ...(state === 'missing fence' ? {} : { fence: 7 }),
        } } },
      });
      expect(direct).toHaveBeenCalledTimes(1);
      expect(direct.mock.calls[0]![1]).toBe(old.internalUrl);
      expect(plugin.get).toHaveBeenCalledWith(old.id);
      const data = response.body.split('\n').find(line => line.startsWith('data:'))!;
      const result = JSON.parse(data.slice(5)).result;
      expect(result.isError).toBe(true);
      const { error } = JSON.parse(result.content[0].text);
      if (state === 'enrolled') {
        expect(request).toHaveBeenCalledExactlyOnceWith(old.owner, device, {
          action: 'call', caller_id: 'alice/helper', name: 'click', arguments: { x: 5 }, lease_id: 'lease', fence: 7,
        });
        expect(error.message).toContain('offline');
      } else {
        expect(request).not.toHaveBeenCalled();
        expect(error.reason).toBe(state === 'pending' ? 'target_unavailable' : 'invalid_request');
      }
    } finally { await app.close(); }
  });

  it('binds the provider allocation by its one-time invitation and isolates it from owner-selected device names', async () => {
    const store = new DeviceStore(':memory:');
    try {
      const owner = { id: 'owner' };
      const personalToken = store.issueEnrollment(owner.id).token;
      const personal = store.enroll(personalToken, publicKey(), 'vm-one');
      const plugin = provider(async ({ id, owner, enrollment }) => {
        expect(enrollment?.origin).toEqual('https://orchestrator.example');
        expect(store.managed(owner.id, id!)).toEqual({ device_id: null });
        expect(() => store.enroll(enrollment!.token, personal.public_key, 'vm-one')).toThrow('new device identity');
        const vm = store.enroll(enrollment!.token, publicKey(), 'arbitrary display name');
        expect(store.managed(owner.id, id!)).toEqual({ device_id: vm.device_id });
        expect(store.managed('another owner', id!)).toBeUndefined();
        expect(store.instanceFor(personal.device_id)).toBeUndefined();
        expect(store.instanceFor(vm.device_id)).toBe('vm-one');
        expect(() => store.enroll(enrollment!.token, publicKey(), 'copy')).toThrow('used enrollment');
        return { id: id!, owner: owner.id, status: 'running', stopped: false };
      });
      await createManagedComputer(plugin, { owner, id: 'vm-one' }, store, 'https://orchestrator.example');
      const device = store.removeManaged(owner.id, 'vm-one');
      expect(store.get(device!)?.revoked_at).toBeTypeOf('number');
      expect(store.managed(owner.id, 'vm-one')).toEqual({ device_id: device });
      expect(store.get(personal.device_id)?.revoked_at).toBeNull();
    } finally { store.close(); }
  });

  it('invalidates the pending invitation if provider creation fails or returns the wrong allocation', async () => {
    const store = new DeviceStore(':memory:');
    try {
      for (const fails of [true, false]) {
        let token = '';
        const plugin = provider(async ({ enrollment }) => {
          token = enrollment!.token;
          if (fails) throw new Error('capacity exhausted');
          return { id: 'different', owner: 'owner', status: 'running', stopped: false };
        });
        await expect(createManagedComputer(plugin, { owner: { id: 'owner' }, id: 'vm' }, store, 'https://example.test')).rejects.toThrow();
        expect(store.managed('owner', 'vm')).toEqual({ device_id: null });
        expect(store.hasPendingEnrollment(token)).toBe(false);
      }
    } finally { store.close(); }
  });
});
