import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DeviceStore } from '../src/device-store.ts';
import { createManagedComputer } from '../src/managed-provider.ts';
import type { Computer, CreateOptions, Provider } from '../src/providers/types.ts';

const publicKey = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();

function provider(create: (opts: CreateOptions) => Promise<Computer>): Provider {
  return { scheme: 'test', list: vi.fn(), listAll: vi.fn(), get: vi.fn(), create, start: vi.fn(), destroy: vi.fn() };
}

describe('managed desktop enrollment', () => {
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
