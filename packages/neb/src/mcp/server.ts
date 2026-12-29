import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest, isJSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { AppContext } from '../server.js';
import { ApiError, toApiError } from '../errors.js';
import type { Principal } from '../presence/index.js';
import { DEFAULT_WAIT_MS, MAX_WAIT_MS, jobsFor, present } from '../process/jobs.js';
import { filePath, withFiles } from '../fs/index.js';
import { m } from '../metrics.js';
import { traceIdsOf } from '../trace-context.js';
import { tracer } from '../tracing.js';
import { beginDesktopRead, DESKTOP_READS, DESKTOP_TOOLS, requireDesktop, sessionInfo } from '../device/session-info.js';
import { hostname } from 'node:os';
import { allowsTool, requireAppLaunch } from '../neb/assets.js';

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface ToolResult { content: Content[]; isError?: boolean; [k: string]: unknown }

const text = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });

async function wrap(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    const err = toApiError(e);
    const hint: Record<string, string> = {
      stale_geometry: 'Take a new screenshot and use its screenshot_id.',
      stale_snapshot: 'Call get_ui_tree or find_element again.',
      stale_handle: 'Call list_windows again.',
    };
    return { content: [{ type: 'text', text: JSON.stringify({ ...err.toBody(), ...(hint[err.reason] ? { hint: hint[err.reason] } : {}) }) }], isError: true };
  }
}

/** The `reason` of a wrap()ped error result, else "error". */
function errorReason(r: ToolResult): string {
  const t = r.content.find((c): c is Extract<Content, { type: 'text' }> => c.type === 'text')?.text;
  try { const reason = JSON.parse(t ?? '').error?.reason; return typeof reason === 'string' ? reason.slice(0, 64) : 'error'; } catch { return 'error'; }
}

const Coord = {
  x: z.number().describe('X coordinate'),
  y: z.number().describe('Y coordinate'),
  screenshot_id: z.string().optional().describe('Interpret x/y in the pixel space of this screenshot (recommended)'),
  space: z.enum(['screen', 'window', 'screenshot', 'normalized']).optional(),
  window: z.string().optional().describe('Window id for space=window|normalized'),
};
const Mods = z.array(z.string()).optional().describe('Modifiers held during the action: ctrl, shift, alt, super');

interface SessionActivity {
  active: number;
  lastUsed: number;
  onIdle?: () => void;
}

async function whileActive<T>(session: SessionActivity | undefined, work: () => Promise<T>): Promise<T> {
  if (!session) return work();
  session.active++;
  try { return await work(); }
  finally {
    session.active--;
    session.lastUsed = Date.now();
    if (!session.active) session.onIdle?.();
  }
}

export function buildMcp(ctx: AppContext, principal: () => Principal, admittedByBroker = false, activity?: SessionActivity): McpServer {
  const { desktop, config } = ctx;
  const mcp = new McpServer({ name: config.service === 'neb' ? 'nebuchadnezzar' : 'ozwell-computer', version: ctx.version }, {
    instructions:
      `${config.service === 'neb' ? 'Exposes only the assets selected by this device owner. ' : ''}Controls a ${desktop.kind === 'x11' ? 'Linux X11' : desktop.kind === 'windows' ? 'native Windows' : 'native macOS'} desktop when shared. Typical loop: screenshot → act using coordinates from that screenshot (pass its screenshot_id) → screenshot to verify. ` +
      'Prefer find_element/ui_action for apps that expose accessibility. Errors carry a "reason"; on stale_geometry take a new screenshot. ' +
      'When a tool result says an update is available, call update_computer at the next break in your work.',
  });

  // Log every tool call by name (operational visibility; also used by the test-coverage check).
  const register = mcp.registerTool.bind(mcp) as (...a: any[]) => unknown;
  (mcp as any).registerTool = (name: string, definition: unknown, cb: (...a: any[]) => Promise<ToolResult>) => {
    if (!allowsTool(config, name)) return;
    // A disconnected HTTP response can finish before the tool itself does.
    return register(name, definition, (...a: any[]) => whileActive(activity, async () => {
      const p = principal();
      // The callback's last argument is the request context (params._meta, HTTP headers).
      const extra = a.at(-1) as { _meta?: unknown; requestInfo?: { headers?: Record<string, unknown> } } | undefined;
      const ids = traceIdsOf(extra?._meta, extra?.requestInfo?.headers);
      ctx.log.info({ tool: name, agent: p.name, session: p.id, ...ids }, 'mcp tool call');
      // A span per tool call, continuing params._meta.traceparent (the orchestrator's
      // instance.callTool span) or the HTTP request's span.
      const meta = extra?._meta as { traceparent?: unknown } | undefined;
      const r = await tracer.withSpan(`mcp.tool ${name}`, { 'mcp.tool.name': name }, async (span) => {
        const res = await wrap(async () => {
          ctx.emergency?.assertSafe();
          if (!allowsTool(config, name)) throw new ApiError('permission_denied', 'The device owner has not shared this tool');
          if (!DESKTOP_TOOLS.has(name)) return cb(...a);
          const run = async () => {
            ctx.emergency?.assertSafe();
            if (!DESKTOP_READS.has(name)) {
              await requireDesktop(ctx);
              return cb(...a);
            }
            const verify = await beginDesktopRead(ctx);
            const result = await cb(...a);
            if (verify) await verify();
            return result;
          };
          return !admittedByBroker && ctx.broker ? ctx.broker.withLocalControl(run) : run();
        });
        // Only the error's reason: its message can quote tool arguments (a path, a command).
        if (res.isError) span?.failRedacted({ reason: errorReason(res) }, `tool ${name}`);
        return res;
      }, { traceparent: meta?.traceparent ?? extra?.requestInfo?.headers?.traceparent });
      m.mcpToolCalls.inc({ tool: name, outcome: r.isError ? 'error' : 'ok' });
      return r;
    }));
  };

  mcp.registerTool('get_session', {
    description: 'Report the daemon user, owner-shared assets, OS session, desktop lock/availability, and independent shell/file availability.', inputSchema: {},
  }, async () => wrap(async () => text(await sessionInfo(ctx))));

  mcp.registerTool('screenshot', {
    description: 'Capture the screen (or one window). Returns an image plus screenshot_id; pass that id with coordinates taken from this image. ' +
      'Set ocr to also get the text in the image as an extra text item.',
    inputSchema: {
      window: z.string().optional(), max_dimension: z.number().int().min(64).max(4096).optional().describe('Default 1280'),
      format: z.enum(['png', 'jpeg', 'webp']).optional(), cursor: z.boolean().optional(),
      ocr: z.boolean().optional().describe('Also return text extracted from the screenshot (OCR via tesseract)'),
    },
  }, async (a) => wrap(async () => {
    const r = await desktop.screenshot({ window: a.window, max_dimension: a.max_dimension ?? 1280, format: a.format ?? 'png', cursor: a.cursor ?? (desktop.kind === 'x11'), quality: 75, ocr: a.ocr });
    const e = r.entry;
    const content: Content[] = [
      { type: 'image', data: r.data.toString('base64'), mimeType: r.contentType },
      { type: 'text', text: JSON.stringify({ screenshot_id: e.id, width: e.imageSize.width, height: e.imageSize.height, native_width: e.nativeSize.width, native_height: e.nativeSize.height, scale: e.scale }) },
    ];
    return { content: r.text !== undefined ? [...content, { type: 'text', text: r.text }] : content };
  }));

  const pointer = (req: any) => wrap(async () => text(await desktop.pointerAction(req, principal())));

  mcp.registerTool('click', {
    description: 'Click at a point.',
    inputSchema: { ...Coord, button: z.enum(['left', 'right', 'middle']).optional(), count: z.number().int().min(1).max(3).optional(), modifiers: Mods },
  }, async (a) => pointer({ action: 'click', ...a }));

  mcp.registerTool('double_click', { description: 'Double-click at a point.', inputSchema: { ...Coord, modifiers: Mods } },
    async (a) => pointer({ action: 'click', count: 2, ...a }));

  mcp.registerTool('move', { description: 'Move the pointer.', inputSchema: { ...Coord } }, async (a) => pointer({ action: 'move', ...a }));

  mcp.registerTool('drag', {
    description: 'Press at (x,y), drag to (to_x,to_y), release. Both points use the same coordinate space.',
    inputSchema: { ...Coord, to_x: z.number(), to_y: z.number(), button: z.enum(['left', 'right', 'middle']).optional(), modifiers: Mods, duration_ms: z.number().int().min(0).max(5000).optional() },
  }, async (a) => pointer({ action: 'drag', ...a, to: { x: a.to_x, y: a.to_y } }));

  mcp.registerTool('scroll', {
    description: 'Scroll the wheel at a point. dy>0 scrolls down, dx>0 scrolls right; units are wheel clicks.',
    inputSchema: { ...Coord, dx: z.number().optional(), dy: z.number().optional(), modifiers: Mods },
  }, async (a) => pointer({ action: 'scroll', ...a }));

  const kb = (req: any) => wrap(async () => text(await desktop.keyboardAction(req, principal())));
  mcp.registerTool('type_text', {
    description: 'Type text into the focused window. mode=paste uses the clipboard (more robust for long or non-ASCII text).',
    inputSchema: { text: z.string(), mode: z.enum(['keystrokes', 'paste']).optional() },
  }, async (a) => kb({ action: 'type', ...a }));
  mcp.registerTool('press_key', {
    description: 'Press a key (e.g. Enter, Escape, Tab, ArrowDown, F5, a) optionally with modifiers.',
    inputSchema: { key: z.string(), modifiers: Mods, repeat: z.number().int().min(1).max(50).optional() },
  }, async (a) => kb({ action: 'press', ...a }));
  mcp.registerTool('hotkey', {
    description: 'Press a key combination, e.g. ["ctrl","shift","t"] or ["alt","F4"].',
    inputSchema: { keys: z.array(z.string()).min(1).max(6) },
  }, async (a) => kb({ action: 'hotkey', keys: a.keys }));

  mcp.registerTool('list_windows', { description: 'List top-level windows with ids, titles, bounds and focus.', inputSchema: {} },
    async () => wrap(async () => text({ windows: await desktop.ctl().windows.list() })));
  mcp.registerTool('activate_window', { description: 'Raise and focus a window.', inputSchema: { window: z.string() } },
    async (a) => wrap(async () => {
      const wm = desktop.ctl().windows;
      await wm.activate(await wm.resolve(a.window));
      return text({ ok: true });
    }));
  mcp.registerTool('launch_app', {
    description: 'Launch a GUI application on the desktop (e.g. "xterm", "firefox-esr").',
    inputSchema: { command: z.string(), args: z.array(z.string()).optional() },
  }, async (a) => wrap(async () => {
    requireAppLaunch(config);
    const r = await desktop.launchApp(a.command, a.args);
    await new Promise((res) => setTimeout(res, 500));
    return text(r);
  }));

  const a11y = () => { if (!ctx.a11y) throw new ApiError('feature_unsupported', 'accessibility disabled', { feature: 'a11y' }); return ctx.a11y; };
  mcp.registerTool('get_ui_tree', {
    description: 'Accessibility tree (flat, pre-order) for a window or the whole desktop. Includes nonempty accessible descriptions (useful for icon controls). Use element_id + snapshot_id with ui_action.',
    inputSchema: { window: z.string().optional(), max_depth: z.number().int().min(0).optional(), max_nodes: z.number().int().min(1).max(5000).optional() },
  }, async (a) => wrap(async () => {
    const t = await a11y().tree({ window: a.window, max_depth: a.max_depth, max_nodes: a.max_nodes ?? 800 });
    return text({ ...t, nodes: t.nodes.map(({ description, app: _a, ...n }) => ({ ...n, ...(description ? { description } : {}) })) });
  }));
  mcp.registerTool('find_element', {
    description: 'Find accessible elements by role, name, description, value, or states. All supplied filters must match. Empty string filters are ignored; use name_empty: true to find unnamed controls.',
    inputSchema: {
      role: z.string().optional().describe('Normalized or AT-SPI role, e.g. button, text_field, menuitem'),
      name: z.string().optional().describe('Exact, case-sensitive accessible name; empty string is ignored'),
      name_contains: z.string().optional().describe('Case-insensitive substring of the accessible name'),
      name_empty: z.boolean().optional().describe('When true, only match controls with an empty accessible name; false adds no constraint'),
      description: z.string().optional().describe('Exact, case-sensitive accessible description; empty string is ignored'),
      description_contains: z.string().optional().describe('Case-insensitive substring of the accessible description, useful for icon controls'),
      value_contains: z.string().optional().describe('Case-insensitive substring of the value'),
      states: z.array(z.string()).optional().describe('States that must all be present'),
      window: z.string().optional(), max_results: z.number().int().min(1).max(200).optional(),
    },
  }, async (a) => wrap(async () => text(await a11y().find(a))));
  mcp.registerTool('ui_action', {
    description: 'Perform an accessibility action on an element: press, focus, set_value, or any action name it lists. Does not move the mouse.',
    inputSchema: { snapshot_id: z.string(), element_id: z.string(), action: z.string(), value: z.string().optional() },
  }, async (a) => wrap(async () => text(await a11y().act(a.snapshot_id, a.element_id, a.action, a.value))));

  mcp.registerTool('get_clipboard', { description: 'Read the clipboard.', inputSchema: {} },
    async () => wrap(async () => text(await desktop.ctl().clipboard.read())));
  mcp.registerTool('set_clipboard', { description: 'Set the clipboard text.', inputSchema: { text: z.string() } },
    async (a) => wrap(async () => text({ generation: await desktop.ctl().clipboard.write({ text: a.text }) })));

  if (config.exec) {
    const jobs = jobsFor(config, desktop);
    mcp.registerTool('run_command', {
      description: 'Run a shell command in the desktop environment (non-interactive). Waits up to wait_ms (default 25 s) ' +
        'and returns {state, exit_code, stdout, stderr}. If it is still going, state is "running" with a job_id: ' +
        'the command keeps running, and you call command_output to wait for it. Use this for long commands (installs, builds) too.',
      inputSchema: {
        command: z.string(), cwd: z.string().optional(),
        timeout_ms: z.number().int().min(1000).max(24 * 3_600_000).optional().describe('Kill the command after this long (default 1 h)'),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe(`How long to wait before handing off (default ${DEFAULT_WAIT_MS}, max ${MAX_WAIT_MS})`),
      },
    }, async (a) => wrap(async () => {
      const id = await jobs.start({ command: a.command, cwd: a.cwd, timeout_ms: a.timeout_ms });
      return text(present(await jobs.wait(id, a.wait_ms ?? DEFAULT_WAIT_MS)));
    }));
    mcp.registerTool('command_output', {
      description: 'Wait for a command started by run_command (by job_id) and return its state and output. ' +
        'Pass stdout_offset/stderr_offset from the previous result to get only new output. ' +
        'Use cancel=true to request termination and check the returned state. Legacy Linux shell jobs cannot be cancelled.',
      inputSchema: {
        job_id: z.string(),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe(`Default ${DEFAULT_WAIT_MS}`),
        stdout_offset: z.number().int().min(0).optional(), stderr_offset: z.number().int().min(0).optional(),
        cancel: z.boolean().optional(),
      },
    }, async (a) => wrap(async () => {
      if (a.cancel) return text(present(await jobs.cancel(a.job_id)));
      return text(present(await jobs.wait(a.job_id, a.wait_ms ?? DEFAULT_WAIT_MS, { stdout: a.stdout_offset, stderr: a.stderr_offset })));
    }));
    mcp.registerTool('read_file', {
      description: 'Read a text file (up to 1 MiB).',
      inputSchema: { path: z.string() },
    }, async (a) => wrap(async () => {
      const path = filePath(a.path);
      return text(await withFiles(config, files => files.readText(path, { maxBytes: 1 << 20 })));
    }));
    mcp.registerTool('write_file', {
      description: 'Write a text file (creates parent directories).',
      inputSchema: { path: z.string(), content: z.string() },
    }, async (a) => wrap(async () => {
      const path = filePath(a.path);
      await withFiles(config, files => files.write(path, a.content));
      return text({ ok: true, path: join(config.fsRoot, path), bytes: Buffer.byteLength(a.content) });
    }));

  }
  return mcp;
}

const SESSION_IDLE_MS = 30 * 60_000;
const MAX_HTTP_SESSIONS = 32;

interface HttpSession {
  id: string;
  transport: StreamableHTTPServerTransport;
  mcp: McpServer;
  principal: Principal;
  activity: SessionActivity;
  closed: boolean;
}

export default async function mcpRoutes(app: FastifyInstance, ctx: AppContext) {
  const sessions = new Map<string, HttpSession>();
  let closing = false;
  const retire = (entry: HttpSession) => {
    if (entry.closed) return;
    entry.closed = true;
    // A tool can still publish presence after its transport closes. Keep the
    // reservation until that work settles and remove its presence last.
    const release = () => {
      sessions.delete(entry.id);
      if (!entry.principal.id) return;
      m.mcpSessions.dec();
      ctx.desktop.presence.leaveByKey(entry.principal.id);
      ctx.log.info({ session: entry.id, agent: entry.principal.name }, ctx.config.service === 'neb' ? 'Dream is gone from me — agent disconnected.' : 'MCP client disconnected');
    };
    if (entry.activity.active) entry.activity.onIdle = release;
    else release();
  };
  const drop = async (entry: HttpSession) => {
    if (entry.closed) return;
    retire(entry);
    await entry.transport.close().catch(() => undefined);
  };
  const reap = () => {
    const now = Date.now();
    for (const entry of sessions.values()) {
      if (!entry.activity.active && now - entry.activity.lastUsed >= SESSION_IDLE_MS) void drop(entry);
    }
  };
  const reaper = setInterval(reap, 60_000);
  reaper.unref();

  const reserve = (): HttpSession => {
    const id = randomUUID();
    const principal: Principal = { kind: 'agent', name: 'agent' };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessioninitialized: () => {
        if (entry.closed) throw new Error('MCP session closed during initialization');
        principal.id = `mcp:${id}`;
        m.mcpSessions.inc();
      },
    });
    const activity = { active: 0, lastUsed: Date.now() };
    const mcp = buildMcp(ctx, () => principal, false, activity);
    const entry: HttpSession = { id, transport, mcp, principal, activity, closed: false };
    mcp.server.oninitialized = () => {
      if (!principal.id || entry.closed) return;
      const ci = mcp.server.getClientVersion();
      principal.name = ci?.name ? String(ci.name).slice(0, 64) : 'agent';
      ctx.log.info({ session: principal.id, agent: principal.name, host: hostname() }, ctx.config.service === 'neb' ? `Signal acquired… dropping you at ${hostname()}… jack in.` : 'MCP client connected');
      ctx.desktop.presence.join({ name: principal.name, kind: 'agent', key: principal.id });
    };
    // The SDK closes the transport on a valid DELETE, but leaves it open on errors.
    mcp.server.onclose = () => retire(entry);
    // Reserve before the first await, including the entire connect/initialize handshake.
    sessions.set(id, entry);
    return entry;
  };

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const error = (status: number, code: number, message: string) =>
      reply.code(status).send({ jsonrpc: '2.0', error: { code, message }, id: null });
    if (closing) return error(503, -32000, 'MCP server is shutting down');
    const sid = req.headers['mcp-session-id'];
    let entry: HttpSession;
    if (sid !== undefined) {
      const current = typeof sid === 'string' && sessions.get(sid);
      if (!current || current.closed || !current.principal.id) return error(404, -32001, 'unknown MCP session');
      entry = current;
    } else {
      if (req.method !== 'POST') return error(400, -32000, 'missing mcp-session-id');
      // A notification without a request ID cannot receive a usable session.
      const message = Array.isArray(req.body) && req.body.length === 1 ? req.body[0] : req.body;
      if (!isJSONRPCRequest(message) || !isInitializeRequest(message))
        return error(400, -32600, 'expected an MCP initialize request');
      if (sessions.size >= MAX_HTTP_SESSIONS) reap();
      if (sessions.size >= MAX_HTTP_SESSIONS) return error(429, -32000, 'MCP session limit reached');
      entry = reserve();
      reply.raw.once('close', () => { if (!reply.raw.writableFinished) void drop(entry); });
    }

    const handle = async () => {
      if (sid === undefined) {
        await entry.mcp.connect(entry.transport);
        if (entry.closed || reply.raw.destroyed || req.raw.socket?.destroyed) return;
      }
      reply.hijack();
      await entry.transport.handleRequest(req.raw, reply.raw, req.body);
    };
    // The SDK's standalone notification stream can stay open for hours while idle.
    if (req.method === 'GET') {
      entry.activity.lastUsed = Date.now();
      return handle();
    }
    let delivered = false;
    try {
      await whileActive(entry.activity, handle);
      delivered = reply.raw.statusCode === 200 && reply.raw.writableEnded;
    } finally {
      if (sid === undefined && (!entry.principal.id || !delivered)) await drop(entry);
    }
  };

  app.post('/mcp', { schema: { hide: true } }, handler);
  app.get('/mcp', { schema: { hide: true } }, handler);
  app.delete('/mcp', { schema: { hide: true } }, handler);
  app.addHook('preClose', async () => {
    closing = true;
    clearInterval(reaper);
    await Promise.all([...sessions.values()].map(drop));
  });
}
