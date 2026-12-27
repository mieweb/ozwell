// Reserve the owner/instance relationship before handing a one-use invitation to a VM provider.
import { generateId, type CreateOptions, type Provider } from './providers/types.ts';
import type { DeviceStore } from './device-store.ts';

export async function createManagedComputer(provider: Provider, options: CreateOptions, store: DeviceStore, origin: string) {
  const id = options.id ?? generateId();
  const token = store.issueManagedEnrollment(options.owner.id, id);
  try {
    const computer = await provider.create({ ...options, id, enrollment: { origin, token } });
    if (computer.id !== id || computer.owner !== options.owner.id) throw new Error('Provider returned a different allocation');
    return computer;
  } catch (error) {
    store.removeManaged(options.owner.id, id);
    throw error;
  }
}
