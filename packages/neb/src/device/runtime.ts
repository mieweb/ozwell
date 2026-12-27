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

/** Adapts the owner's selected assets to the same connector interface as a provisioned appliance. */
class NebRuntime implements ConnectorRuntime {
  private clients = new Map<string, Promise<{ client: Client; close: () => Promise<void> }>>();
  readonly broker: DeviceBroker;
  readonly log: AppContext['log'];
  constructor(private ctx: AppContext, stateFile: string, private name?: string) {
    this.log = ctx.log;
    this.broker = new DeviceBroker(stateFile + '.lease.json', () => requireDesktop(ctx),
      () => hasAsset(ctx.config, 'shell') && ctx.config.exec,
      () => hasAsset(ctx.config, 'files') && ctx.config.exec,
      name => allowsTool(ctx.config, name));
  }
  assertSafe() { this.ctx.emergency?.assertSafe(); }
  async close() {
    await Promise.allSettled([...this.clients.values()].map(async (pending) => (await pending).close()));
    this.clients.clear();
  }
  private client(caller: string) {
    const existing = this.clients.get(caller);
    if (existing) return existing;
    if (this.clients.size >= 32) throw new Error('Maximum active device callers reached');
    const pending = (async () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = buildMcp(this.ctx, () => ({ id: `device:${caller}`, name: caller.slice(0, 64), kind: 'agent' }), true);
      const client = new Client({ name: 'nebuchadnezzar', version: '1' });
      await server.connect(serverTransport); await client.connect(clientTransport);
      return { client, close: async () => { await client.close(); await server.close(); } };
    })();
    this.clients.set(caller, pending);
    return pending;
  }

  async call(name: string, args: Record<string, unknown>, caller: string) {
    this.ctx.emergency?.assertSafe();
    const { client } = await this.client(caller);
    return client.callTool({ name, arguments: args }, undefined, { timeout: 11 * 60_000 });
  }

  async status(): Promise<Omit<ComputerDeviceStatus, 'lease' | 'coordination'>> {
    const session = await sessionInfo(this.ctx);
    const { client } = await this.client('__inventory__');
    const nativeUnsupported = new Set(['drag', 'activate_window', 'launch_app']);
    const tools = (await client.listTools()).tools.map((t) => t.name).filter((name) =>
      (DESKTOP_TOOLS.has(name) || SHELL_TOOLS.has(name) || FILE_TOOLS.has(name) || name === 'get_session') &&
      allowsTool(this.ctx.config, name) &&
      (this.ctx.desktop.kind === 'x11' || !nativeUnsupported.has(name)));
    return {
      name: this.name ?? hostname(), platform: process.platform, hostname: hostname(), backend: this.ctx.desktop.kind,
      user: session.user ?? daemonUser(), session: { state: session.state, session_id: session.session_id, session_generation: session.session_generation, ...(session.reason ? { reason: session.reason } : {}) },
      shared_assets: session.shared_assets, desktop_available: session.desktop_available,
      shell_available: session.shell_available, files_available: session.files_available,
      tools,
      ...(hasAsset(this.ctx.config, 'desktop') ? { features: { ...this.ctx.desktop.status().features, vnc: { available: false, limitation: 'Use the session-checked desktop preview' } } } : {}),
    };
  }
}

export function createNebRuntime(ctx: AppContext, stateFile: string, name?: string): ConnectorRuntime {
  return new NebRuntime(ctx, stateFile, name);
}
