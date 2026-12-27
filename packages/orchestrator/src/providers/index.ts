// Provider plugins are installed by the operator. A device-only server needs no VM driver.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ToolDef } from '../mcp.ts';
import type { Provider, ProviderFactory } from './types.ts';

export interface ProviderPlugin {
  providerFactories: Record<string, ProviderFactory>;
  catalog: ToolDef[];
}

const registry = new Map<string, ProviderFactory>();

export function registerProvider(scheme: string, factory: ProviderFactory) {
  registry.set(scheme.toLowerCase(), factory);
}

export async function loadProviderPlugin(env: NodeJS.ProcessEnv): Promise<ProviderPlugin> {
  const name = env.ORCHESTRATOR_PROVIDER_MODULE || '@mieweb/ozwell-computer-provider';
  const plugin = await import(isAbsolute(name) ? pathToFileURL(name).href : name);
  if (!plugin.providerFactories || typeof plugin.providerFactories !== 'object' || !Array.isArray(plugin.catalog))
    throw new Error('Orchestrator provider plugins must export providerFactories and catalog.');
  return plugin;
}

export async function providerFromUri(uri: string, env: NodeJS.ProcessEnv = process.env, plugin?: ProviderPlugin): Promise<Provider> {
  let parsed: URL;
  try { parsed = new URL(uri); } catch { throw new Error('PROVIDER_URI must be an absolute URI'); }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  const registered = registry.get(scheme);
  if (registered) return registered(parsed, env);
  const factories = (plugin ?? await loadProviderPlugin(env)).providerFactories;
  if (!Object.hasOwn(factories, scheme) || typeof factories[scheme] !== 'function') throw new Error(`no provider for scheme "${scheme}"`);
  return factories[scheme](parsed, env);
}
