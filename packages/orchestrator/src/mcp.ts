// The orchestrator's MCP server: management tools plus every ozwell-computer tool with an
// added instance_id. Stateless: a fresh MCP server per HTTP request, the requester comes
// from Ozwell's headers on that request, and computers are looked up in the provider.
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createManagedComputer } from './managed-provider.ts';
import { observedUser, type Computer, type Provider, type Requester } from './providers/types.ts';
import { INVALID_REQUEST_CODES, InstanceClient, InstanceError } from './instance-client.ts';
import { SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { Metrics } from './metrics.ts';
import type { OpKind, Operation, OperationTracker } from './operations.ts';
import type { ComputerCache } from './computer-cache.ts';
import type { DeviceHub } from './device-hub.ts';
import { callDeviceTool, deviceTools, isDeviceTool } from './device-tools.ts';

const tracer = trace.getTracer('ozwell-computer-orchestrator');

export interface ToolDef { name: string; description?: string; inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown } }

export function loadCatalog(path: string | URL): ToolDef[] {
  return JSON.parse(readFileSync(path, 'utf8')).tools;
}

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (reason: string, message: string) => ({ ...text({ error: { reason, message } }), isError: true });

/** How long after creation a stopped computer is taken to be still starting. */
export const SETTLE_MS = 10 * 60_000;

/** A new computer can report stopped while its platform provisions it (opensource-server:
 * creating → offline → running). It isn't stopped: it's starting, and needs no start_computer.
 * Only that transient "offline": a Docker container that exited (crashed) is really stopped. */
export function settling(c: Computer | null | undefined, now = Date.now()): boolean {
  if (!c?.stopped || c.status !== 'offline' || !c.createdAt) return false;
  const t = Date.parse(c.createdAt);
  return Number.isFinite(t) && now - t >= -60_000 && now - t < SETTLE_MS;
}

/** What the user/LLM sees about a computer. The token only appears inside the viewer link. */
export function describe(c: Computer) {
  const base = c.externalUrl ?? c.internalUrl;
  const starting = settling(c);
  return {
    instance_id: c.id,
    display_name: c.displayName ?? null,
    status: starting ? 'starting' : c.status,
    stopped: starting ? false : c.stopped,
    created_at: c.createdAt ?? null,
    viewer_url: base && c.token ? `${base.replace(/\/+$/, '')}/?token=${encodeURIComponent(c.token)}` : base ?? null,
  };
}

const managementTools = (maxInstances: number | undefined, canStop: boolean): ToolDef[] => [
  {
    name: 'list_computers',
    description: 'List your ozwell-computers (virtual Linux desktops) with their current status. Use an instance_id with the other tools; a computer with stopped: true must be started with start_computer first.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_computer',
    description: 'Create a new ozwell-computer for you. Waits up to ~40 s for it to start and returns its instance_id and a viewer_url the user can open to watch or take over the screen. If ready is false it is still starting: call get_computer (which also waits) until ready is true.' +
      (maxInstances === undefined ? '' : ` Each user may have at most ${maxInstances} computer(s): prefer reusing an existing one from list_computers.`),
    inputSchema: { type: 'object', properties: { display_name: { type: 'string', description: 'Optional friendly label' } } },
  },
  {
    name: 'get_computer',
    description: 'Status, readiness and viewer_url of one of your computers. If it is still starting, waits up to ~40 s for it. If it is stopped, call start_computer.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
  {
    name: 'start_computer',
    description: 'Start one of your computers that is stopped (computers may be stopped when idle; nothing on them is lost). Waits up to ~40 s for it like create_computer; if ready is false, call get_computer until ready is true.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
  ...(canStop ? [{
    name: 'stop_computer',
    description: 'Stop your running virtual computer, keeping its disk for start_computer.',
    inputSchema: { type: 'object' as const, properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  }] : []),
  {
    name: 'destroy_computer',
    description: 'Permanently delete one of your computers and everything on it.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'] },
  },
];

/** Computer tools with an instance_id parameter added. */
export function proxiedTools(catalog: ToolDef[]): ToolDef[] {
  return catalog.map((t) => ({
    ...t,
    description: `${t.description ?? ''} (Runs on the computer given by instance_id; see list_computers / create_computer.)`.trim(),
    inputSchema: {
      ...t.inputSchema,
      properties: { instance_id: { type: 'string', description: 'Which of your computers to use' }, ...(t.inputSchema.properties ?? {}) },
      required: ['instance_id', ...(t.inputSchema.required ?? []).filter((r) => r !== 'instance_id')],
    },
  }));
}

export interface OrchestratorDeps {
  provider: Provider;
  catalog: ToolDef[];
  client: InstanceClient;
  version: string;
  readyTimeoutMs?: number;
  /** Per-user limit on computers; undefined means unlimited. */
  maxInstances?: number;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
  /** Tool-call metrics; omitted means none are recorded. */
  metrics?: Metrics;
  /** Operation timing (operations.ts); omitted means none is recorded. */
  operations?: OperationTracker;
  /** Computers for desktop tool calls (computer-cache.ts); omitted means a lookup per call. */
  cache?: ComputerCache | null;
  /** Opt-in registered-device pilot; independent from provisioned computer ownership. */
  devices?: DeviceHub;
  /** Canonical endpoint sent only to a provisioning plugin. */
  enrollmentOrigin?: () => string;
}

function requireOwned(c: Computer | null, id: string, owner: string): Computer {
  if (!c || c.owner !== owner || c.id !== id) throw new InstanceError('target_unavailable', `no computer ${id}; call list_computers`);
  return c;
}

/** Is the computer up? (Re-reads it: providers may only learn URLs while it starts.) */
export async function isReady(provider: Provider, id: string, owner?: string): Promise<{ c: Computer | null; ready: boolean }> {
  const c = await provider.get(id);
  // Providers can reuse an ID while we wait. Check the new record before contacting its URL.
  if (c && owner !== undefined) requireOwned(c, id, owner);
  if (!c?.internalUrl) return { c, ready: false };
  try {
    return { c, ready: (await fetch(`${c.internalUrl}/health`, { signal: AbortSignal.timeout(3000) })).status === 204 };
  } catch {
    return { c, ready: false };
  }
}

/** Wait until ready or the budget runs out (wait, then hand off; see create_computer). While
 * `starting`, a stopped status is expected (the platform hasn't caught up) and not final. */
export function waitReady(provider: Provider, c: Computer, timeoutMs: number, starting = false, intervalMs = 1500) {
  const { id, owner } = c;
  return tracer.startActiveSpan('readiness.poll', { attributes: { 'ozwell.instance_id': c.id, 'ozwell.starting': starting } }, async (span) => {
    const end = Date.now() + timeoutMs;
    try {
      for (let attempt = 1; ; attempt++) {
        const last = await isReady(provider, id, owner);
        // The allocation can disappear between polls or change during the health request.
        const current = requireOwned(last.c, id, owner);
        // /health can answer before the provider stops reporting the computer as stopped.
        const ready = last.ready && !current.stopped;
        const dead = current.stopped ? !(starting || settling(current)) : ['failed', 'missing', 'dead'].includes(current.status);
        span.addEvent('attempt', { attempt, 'ozwell.status': current.status, 'ozwell.health_ok': last.ready });
        if (ready || dead || Date.now() >= end) {
          span.setAttributes({ 'ozwell.ready': ready, 'ozwell.attempts': attempt, 'ozwell.dead': dead });
          return { c: { ...current }, ready };
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    } finally {
      span.end();
    }
  });
}

/** Under common 60 s MCP client request timeouts. */
export const CREATE_WAIT_MS = 40_000;

const stoppedError = (c: Computer) => settling(c)
  ? fail('target_unavailable', `computer ${c.id} is still starting; call get_computer with instance_id "${c.id}" (it waits until it's ready), then retry`)
  : fail('computer_stopped', `computer ${c.id} is stopped (status: ${c.status}); call start_computer with instance_id "${c.id}", then retry`);

/** Arguments that are credentials, per tool: kept out of logs and spans. */
const SECRET_ARGS = new Map<string, string[]>([['set_cookie', ['value']]]);

/** Tool arguments as logged and traced, with credentials replaced. */
export function observedArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'device_call') return { device_id: args.device_id, name: args.name };
  const secret = SECRET_ARGS.get(name)?.filter((k) => k in args);
  if (!secret?.length) return args;
  return { ...args, ...Object.fromEntries(secret.map((k) => [k, '[REDACTED]'])) };
}

/** Span attribute size cap: larger arguments (e.g. pasted files) are truncated with their size. */
const MAX_ATTR = 8192;
const argsAttr = (args: Record<string, unknown>) => {
  const j = JSON.stringify(args);
  return j.length <= MAX_ATTR ? j : `${j.slice(0, MAX_ATTR)}…(${j.length} bytes)`;
};

/** The reason of an isError tool result: ours and the computer's are JSON
 * `{error:{reason}}`; the MCP SDK reports invalid arguments as "MCP error -32602: ...". */
export function errorReason(text: string | undefined): string {
  try {
    const r = JSON.parse(text ?? '')?.error?.reason;
    if (typeof r === 'string') return r;
  } catch { /* not JSON */ }
  const code = /^MCP error (-\d+)/.exec(text ?? '')?.[1];
  return code && INVALID_REQUEST_CODES.has(Number(code)) ? 'invalid_request' : 'tool_error';
}

/** End a tool-call span from its result: `isError` results are errors with their reason. */
function finishToolSpan(span: Span, result: any): { outcome: 'ok' | 'error'; reason?: string } {
  let reason: string | undefined;
  let ready: unknown;
  if (result?.isError) {
    reason = errorReason(result.content?.[0]?.text);
    span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
    span.setAttribute('error.type', reason);
  } else {
    try { ready = JSON.parse(result?.content?.[0]?.text ?? '{}')?.ready; } catch { /* not JSON */ }
    if (typeof ready === 'boolean') span.setAttribute('ozwell.ready', ready);
  }
  return reason ? { outcome: 'error', reason } : { outcome: 'ok' };
}

// Both HTTP modes build a fresh MCP server per request. Coordinate on the
// shared provider so each owner sees prior creates before checking quota.
const createQueues = new WeakMap<Provider, Map<string, Promise<void>>>();
const activeStarts = new WeakMap<Provider, Map<string, { owner: string; result: ReturnType<typeof waitReady> }>>();

async function admitCreate<T>({ provider, maxInstances }: OrchestratorDeps, owner: string, work: () => Promise<T>): Promise<T> {
  if (maxInstances === undefined) return work();
  let queues = createQueues.get(provider);
  if (!queues) {
    queues = new Map();
    createQueues.set(provider, queues);
  }
  const result = (queues.get(owner) ?? Promise.resolve()).then(work);
  // Only the originating caller receives a failure. The next caller rechecks
  // the provider after either outcome, including a partial provisioning failure.
  const done = result.then(() => {}, () => {});
  queues.set(owner, done);
  try { return await result; }
  finally { if (queues.get(owner) === done) queues.delete(owner); }
}

export function buildMcpServer(deps: OrchestratorDeps, user: Requester): Server {
  const { provider, client } = deps;
  const proxied = proxiedTools(deps.catalog);
  if (deps.devices) for (const tool of proxied) {
    tool.inputSchema.properties = { ...tool.inputSchema.properties,
      lease_id: { type: 'string', description: 'Managed desktop lease from acquire_device.' },
      fence: { type: 'integer', minimum: 0 },
    };
  }
  const proxiedNames = new Set(proxied.map((t) => t.name));
  const server = new Server({ name: 'ozwell-computer-orchestrator', version: deps.version }, {
    capabilities: { tools: {} },
    instructions:
      'Manages per-user virtual Linux desktops (ozwell-computers). Call list_computers, or create_computer if you have none, ' +
      'then pass its instance_id to the desktop tools (screenshot, click, type_text, ...). Share viewer_url with the user so they can watch. ' +
      'Idle computers may be stopped: start them with start_computer.' +
      (deps.devices ? ' For paired devices and newly provisioned computers, use list_devices, acquire_device, device_call then release_device. Use the returned device_id for all four.' : ''),
  });

  const ops = deps.operations;
  /** Link the current tool-call span to an operation's own trace. */
  const linkOp = (op: Operation | undefined) => { if (op) trace.getActiveSpan()?.addLink(op.link()); };
  /** Run a create/start/destroy provider call as (or joined to) an operation. */
  const operation = async <T extends Computer | void>(kind: OpKind, id: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const op = ops?.begin(kind, id);
    linkOp(op);
    try {
      const r = await fn();
      op?.enqueued(r || undefined);
      return r;
    } catch (e) {
      op?.fail(e);
      throw e;
    }
  };
  const timed = <T>(kind: 'list' | 'get', fn: () => Promise<T>) => (ops ? ops.timed(kind, fn, linkOp) : fn());
  const summary = (c: Computer) => {
    const managed = deps.devices?.store.managed(c.owner, c.id);
    return { ...describe(c), ...(managed && { device_id: managed.device_id }) };
  };
  const observed = (c: Computer, ready: boolean) => { ops?.observe(c, ready); return text({ ...summary(c), ready }); };

  const instanceId = (id: unknown) => {
    if (typeof id !== 'string' || !id) throw new InstanceError('invalid_request', 'instance_id is required');
    return id;
  };
  /** A computer the requester owns, or a not-found error (others' computers are invisible). */
  const mine = async (value: unknown): Promise<Computer> => {
    const id = instanceId(value);
    const c = await timed('get', () => provider.get(id));
    deps.cache?.set(c?.id === id ? c : null, id); // never cache a different allocation under this ID
    return requireOwned(c, id, user.id);
  };

  const waitForMine = async (c: Computer, starting = false) => {
    const id = c.id;
    try {
      return await waitReady(provider, requireOwned(c, id, user.id), deps.readyTimeoutMs ?? CREATE_WAIT_MS, starting);
    } catch (e) {
      // A desktop call must not reuse the address cached by the initial ownership lookup.
      if (e instanceof InstanceError && e.reason === 'target_unavailable') deps.cache?.delete(id);
      throw e;
    }
  };

  const startComputer = async (initial: Computer) => {
    const { id } = initial;
    // Every caller has done its own ownership lookup. Never share an old
    // owner's start result or provider error after an instance ID is reused.
    let starts = activeStarts.get(provider);
    const active = starts?.get(id);
    if (active) {
      if (active.owner !== user.id) throw new InstanceError('target_unavailable', 'computer allocation changed; call list_computers');
      linkOp(ops?.inFlight(id));
      return active.result;
    }
    if (!initial.stopped || settling(initial)) {
      linkOp(ops?.inFlight(id));
      return waitForMine(initial, initial.stopped);
    }
    if (!starts) {
      starts = new Map();
      activeStarts.set(provider, starts);
    }
    // Recheck inside admission. A delayed lookup can outlive another start,
    // and starting an already running computer can restart it.
    const result = Promise.resolve().then(async () => {
      const current = await mine(id);
      if (!current.stopped || settling(current)) {
        linkOp(ops?.inFlight(id));
        return waitForMine(current, current.stopped);
      }
      const started = await operation('start', id, () => provider.start(id));
      deps.cache?.delete(id); // another lookup may have cached the old URL while starting
      // The provider can continue reporting stopped while it boots.
      return waitForMine(requireOwned(started, id, user.id), true);
    });
    starts.set(id, { owner: user.id, result });
    try { return await result; }
    finally { starts.delete(id); }
  };

  /** For desktop tools: a cached running computer, else a fresh lookup. */
  const target = async (id: string): Promise<{ c: Computer; hit: boolean }> => {
    const cached = deps.cache?.get(id);
    if (cached && cached.id === id && cached.owner === user.id) return { c: cached, hit: true };
    return { c: await mine(id), hit: false };
  };
  const cacheResult = (result: 'hit' | 'miss' | 'revalidated') => {
    if (!deps.cache) return;
    deps.metrics?.computerCache.inc({ result });
    trace.getActiveSpan()?.setAttribute('ozwell.cache', result);
  };

  /** The quota error when the requester is at the limit, else null. Counted from the provider so it survives restarts. */
  const overQuota = async () => {
    const max = deps.maxInstances;
    if (max === undefined) return null;
    const existing = await timed('list', () => provider.list(user.id));
    if (existing.length < max) return null;
    return {
      ...text({
        error: {
          reason: 'quota_exceeded',
          message: `You already have ${existing.length} computer(s); the limit is ${max}. ` +
            'Reuse one of the computers below by its instance_id. Only if the user explicitly agrees, ' +
            'call destroy_computer on one they choose to free up quota, then create_computer again. ' +
            'Never destroy a computer without asking the user first: everything on it is lost.',
        },
        computers: existing.map(summary),
      }),
      isError: true,
    };
  };

  const tools = [...managementTools(deps.maxInstances, !!provider.stop), ...proxied, ...(deps.devices ? deviceTools : [])];
  const advertisedNames = new Set(tools.map(tool => tool.name));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, (req, extra): Promise<any> => {
    const { name } = req.params;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    return tracer.startActiveSpan(`mcp.tools/call ${name}`, {
      attributes: {
        'mcp.method.name': 'tools/call', 'gen_ai.tool.name': name, 'enduser.id': observedUser(user),
        'ozwell.provider': provider.scheme, 'ozwell.tool.arguments': argsAttr(observedArgs(name, args)),
        ...(typeof args.instance_id === 'string' ? { 'ozwell.instance_id': args.instance_id } : {}),
        ...(extra?.sessionId ? { 'mcp.session.id': extra.sessionId } : {}),
      },
    }, async (span) => {
      const t0 = performance.now();
      let end: { outcome: string; reason?: string } = { outcome: 'error', reason: 'internal' };
      try {
        const result = await callTool(name, args);
        end = finishToolSpan(span, result);
        return result;
      } finally {
        // The registry retains a counter and histogram for every distinct label.
        const tool = advertisedNames.has(name) ? name : 'unknown';
        deps.metrics?.observeToolCall(tool, end.outcome, (performance.now() - t0) / 1000, end.reason);
        span.end();
      }
    });
  });

  const callTool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    if (deps.devices && isDeviceTool(name)) return callDeviceTool(deps.devices, user, name, args);
    // Full arguments by decision (docs/observability-plan.md), except credentials such as
    // set_cookie's value. Results (get_cookies, delete_cookie) are never logged.
    deps.log?.info({ tool: name, user: observedUser(user), instance: args.instance_id, args: observedArgs(name, args) }, 'tool call');
    try {
      switch (name) {
        case 'list_computers':
          return text({ computers: (await timed('list', () => provider.list(user.id))).map(summary) });
        case 'create_computer': {
          const admission = await admitCreate(deps, user.id, async () => {
            const over = await overQuota();
            if (over) return { over };
            const display = typeof args.display_name === 'string' ? args.display_name.slice(0, 64) : undefined;
            const options = { owner: user, displayName: display };
            const created = await operation('create', undefined, () => deps.devices && deps.enrollmentOrigin
              ? createManagedComputer(provider, options, deps.devices.store, deps.enrollmentOrigin())
              : provider.create(options));
            return { created };
          });
          if (admission.over) return admission.over;
          // The allocation now counts in provider.list. Readiness polling does
          // not need to block any queued quota checks for this owner.
          const { c, ready } = await waitForMine(admission.created, true);
          return observed(c, ready);
        }
        case 'get_computer': {
          const c0 = await mine(args.instance_id);
          linkOp(ops?.inFlight(c0.id));
          const { c, ready } = await waitForMine(c0);
          return observed(c, ready);
        }
        case 'start_computer': {
          const initial = await mine(args.instance_id);
          deps.cache?.delete(initial.id); // its URL may change on start
          const { c, ready } = await startComputer(initial);
          return observed(c, ready);
        }
        case 'stop_computer': {
          if (!provider.stop) return fail('feature_unsupported', 'This provider does not support stopping computers.');
          const c = await mine(args.instance_id);
          const stopped = c.stopped ? c : await provider.stop(c.id);
          deps.cache?.delete(c.id);
          return text(summary(stopped));
        }
        case 'destroy_computer': {
          const c = await mine(args.instance_id);
          await operation('destroy', c.id, () => provider.destroy(c.id));
          deps.devices?.removeManaged(user.id, c.id);
          deps.cache?.delete(c.id);
          return text({ ok: true, instance_id: c.id });
        }
        default: {
          if (!proxiedNames.has(name)) return fail('invalid_request', `unknown tool ${name}`);
          const id = instanceId(args.instance_id);
          const { c, hit } = await target(id);
          cacheResult(hit ? 'hit' : 'miss');
          const { instance_id: _drop, ...rest } = args;
          // The computer shows this as the agent's name, so never the user's.
          const agent = user.agentName ?? 'agent';
          const call = (c: Computer) => {
            // An ID can be reallocated to a managed device during a failed
            // direct call. Resolve the route on every attempt, including retries.
            requireOwned(c, id, user.id);
            const managed = deps.devices?.store.managed(user.id, id);
            if (managed && deps.devices) {
              if (!managed.device_id) return fail('target_unavailable', 'Waiting for the provisioned desktop to enroll.');
              const { lease_id, fence, ...toolArgs } = rest;
              return callDeviceTool(deps.devices, user, 'device_call', {
                device_id: managed.device_id, name, arguments: toolArgs, lease_id, fence,
              });
            }
            if (c.stopped) return stoppedError(c);
            if (!c.internalUrl || !c.token) return fail('target_unavailable', `computer ${c.id} is ${c.status} and not reachable`);
            const url = c.internalUrl, token = c.token;
            return tracer.startActiveSpan('instance.callTool', { attributes: { 'ozwell.instance_id': c.id, 'gen_ai.tool.name': name } },
              (span) => client.callTool(`${c.id}\u0000${user.id}\u0000${agent}`, url, token, agent, name, rest)
                // The computer answered: for a new one, that's the client seeing it ready.
                .then((r) => { ops?.observe(c, true); return r; })
                .catch((e) => { span.recordException(e); span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message }); throw e; })
                .finally(() => span.end()));
          };
          // Failures where the request certainly didn't reach (or wasn't accepted by) the
          // computer: it may have stopped, moved, or been replaced. Safe to retry once.
          const notDelivered = (e: unknown) => e instanceof InstanceError && (e.unreachable || e.reason === 'unauthenticated');
          try {
            return await call(c);
          } catch (e) {
            if (!notDelivered(e)) throw e;
            deps.cache?.delete(id);
            if (hit) {
              // The cached entry may be stale: look it up again and retry once.
              cacheResult('revalidated');
              return await call(await mine(id));
            }
            if (!(e instanceof InstanceError && e.unreachable)) throw e;
            // Best effort: a failed lookup keeps the original error.
            const now = await provider.get(id).catch(() => null);
            if (now?.stopped && now.id === id && now.owner === user.id) return stoppedError(now);
            throw e;
          }
        }
      }
    } catch (e) {
      if (e instanceof InstanceError) return fail(e.reason, e.message);
      deps.log?.warn({ tool: name, err: (e as Error).message }, 'tool failed');
      return fail('internal', (e as Error).message);
    }
  };
  return server;
}
