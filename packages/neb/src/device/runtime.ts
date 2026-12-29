import { hostname } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcp } from '../mcp/server.js';
import type { AppContext } from '../server.js';
import { allowsTool, hasAsset } from '../neb/assets.js';
import { DeviceBroker } from './broker.js';
import type { ComputerDeviceStatus } from './protocol.js';
import { daemonUser, DESKTOP_TOOLS, FILE_TOOLS, requireDesktop, sessionInfo, SHELL_TOOLS } from './session-info.js';
import type { ConnectorRuntime } from './connector.js';

const INVENTORY = Symbol('inventory');
interface ClientSlot {
  pending: Promise<{ client: Client; close: () => Promise<void> }>;
  active: number;
}

/** Adapts the owner's selected assets to the same connector interface as a provisioned appliance. */
class NebRuntime implements ConnectorRuntime {
  private clients = new Map<string | typeof INVENTORY, ClientSlot>();
  private generation = 0;
  readonly broker: DeviceBroker;
  readonly log: AppContext['log'];
  constructor(private ctx: AppContext, stateFile: string, private name?: string) {
    this.log = ctx.log;
    this.broker = new DeviceBroker(stateFile + '.lease.json', () => requireDesktop(ctx),
      () => hasAsset(ctx.config, 'shell') && ctx.config.exec,
      () => hasAsset(ctx.config, 'files') && ctx.config.exec,
      name => allowsTool(ctx.config, name), undefined, undefined, () => this.viewer());
  }
  private viewer() {
    this.assertSafe();
    if (!hasAsset(this.ctx.config, 'desktop')) return undefined;
    return { control: !this.ctx.config.viewOnly && this.ctx.desktop.status().features.input.available };
  }
  assertSafe() { this.ctx.emergency?.assertSafe(); }
  async close() {
    this.generation++;
    const previous = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(previous.map(async ({ pending }) => (await pending).close()));
  }

  private async connectClient(caller: string) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildMcp(this.ctx, () => ({ id: `device:${caller}`, name: caller.slice(0, 64), kind: 'agent' }), true);
    const client = new Client({ name: 'nebuchadnezzar', version: '1' });
    const close = async () => { await Promise.allSettled([client.close(), server.close()]); };
    try {
      await server.connect(serverTransport); await client.connect(clientTransport);
      return { client, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  private async withClient<T>(caller: string | typeof INVENTORY, work: (client: Client) => Promise<T>) {
    let slot = this.clients.get(caller);
    if (!slot) {
      // Inventory must still work when all caller slots are busy.
      if (caller !== INVENTORY && this.clients.size - Number(this.clients.has(INVENTORY)) >= 32) {
        const idle = [...this.clients].find(([key, entry]) => key !== INVENTORY && !entry.active);
        if (!idle) throw new Error('Maximum active device callers reached');
        this.clients.delete(idle[0]);
        void idle[1].pending.then(({ close }) => close());
      }
      slot = { pending: this.connectClient(caller === INVENTORY ? '__inventory__' : caller), active: 0 };
      this.clients.set(caller, slot);
    }
    // Pin the slot across both initialization and the entire MCP request.
    slot.active++;
    try {
      const { client } = await slot.pending.catch(error => {
        if (this.clients.get(caller) === slot) this.clients.delete(caller);
        throw error;
      });
      if (this.clients.get(caller) !== slot) throw new Error('Device runtime is closed');
      return await work(client);
    } finally {
      slot.active--;
    }
  }

  async call(name: string, args: Record<string, unknown>, caller: string) {
    this.ctx.emergency?.assertSafe();
    return this.withClient(caller, client => client.callTool({ name, arguments: args }, undefined, { timeout: 11 * 60_000 }));
  }

  listTools() {
    return this.withClient(INVENTORY, client => client.listTools());
  }

  async status(): Promise<Omit<ComputerDeviceStatus, 'lease' | 'coordination'>> {
    // A previous connector's heartbeat may finish after a restart. It must
    // not open an inventory client in the new connector's pool.
    const generation = this.generation;
    const session = await sessionInfo(this.ctx);
    if (generation !== this.generation) throw new Error('Device runtime is closed');
    const inventory = await this.listTools();
    const nativeUnsupported = new Set(['drag', 'activate_window', 'launch_app']);
    const tools = inventory.tools.map((t) => t.name).filter((name) =>
      (DESKTOP_TOOLS.has(name) || SHELL_TOOLS.has(name) || FILE_TOOLS.has(name) || name === 'get_session') &&
      allowsTool(this.ctx.config, name) &&
      (this.ctx.desktop.kind === 'x11' || !nativeUnsupported.has(name)));
    return {
      name: this.name ?? hostname(), platform: process.platform, hostname: hostname(), backend: this.ctx.desktop.kind,
      user: session.user ?? daemonUser(), session: { state: session.state, session_id: session.session_id, session_generation: session.session_generation, ...(session.reason ? { reason: session.reason } : {}) },
      shared_assets: session.shared_assets, desktop_available: session.desktop_available,
      shell_available: session.shell_available, files_available: session.files_available,
      tools,
      ...(hasAsset(this.ctx.config, 'desktop') ? {
        viewer: this.viewer(),
        features: { ...this.ctx.desktop.status().features, vnc: { available: false, limitation: 'Use the session-checked desktop viewer' } },
      } : {}),
    };
  }
}

export function createNebRuntime(ctx: AppContext, stateFile: string, name?: string): ConnectorRuntime & Pick<NebRuntime, 'listTools' | 'close'> {
  return new NebRuntime(ctx, stateFile, name);
}
