// Minimal MCP Streamable-HTTP client for calling an instance's tools.
//
// Plain JSON-RPC over fetch: no background SSE stream (the SDK client's stream abort
// surfaces as an unhandled error). Sessions are cached per instance+user as an
// optimisation only; a lost session (instance restarted) is simply re-initialised.
import { context, propagation } from '@opentelemetry/api';
import { MAX_FRAME_BYTES } from '../../neb/src/device/protocol.ts';
import { readBounded } from './bounded-response.ts';

const PROTOCOL = '2025-06-18';

/** W3C trace context of the active span (`traceparent`, maybe `tracestate`); empty when untraced. */
export function traceCarrier(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}
const IDLE_MS = 5 * 60_000;
// Longer than any tool's own limit (run_command allows timeout_ms up to 10 min).
const CALL_TIMEOUT_MS = 11 * 60_000;

interface Session { id: string; protocol: string }
interface CachedSession {
  url: string;
  token: string;
  ready: Promise<Session>;
  active: number;
  lastUsed: number;
}

/** JSON-RPC codes for a malformed request (invalid request, unknown method, invalid params). */
export const INVALID_REQUEST_CODES = new Set([-32600, -32601, -32602]);

/** fetch failure codes meaning the connection was never made, so nothing was sent. */
export const NOT_SENT = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

export class InstanceError extends Error {
  readonly reason: string;
  /** A proxy 503 or a connection never made: the request didn't reach the computer, which may
   * have been stopped or moved. */
  readonly unreachable: boolean;
  constructor(reason: string, message: string, unreachable = false) { super(message); this.reason = reason; this.unreachable = unreachable; }
}

export class InstanceClient {
  private sessions = new Map<string, CachedSession>();
  private closed = false;
  private seq = 0;
  private reaper: NodeJS.Timeout;

  constructor() {
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.sessions) {
        if (!entry.active && now - entry.lastUsed >= IDLE_MS) this.retire(key, entry);
      }
    }, 60_000);
    this.reaper.unref();
  }

  close() {
    this.closed = true;
    clearInterval(this.reaper);
    for (const [key, entry] of this.sessions) this.retire(key, entry);
  }

  private acquire(key: string, url: string, token: string, clientName: string): CachedSession {
    if (this.closed) throw new InstanceError('target_unavailable', 'the instance client is closed');
    const current = this.sessions.get(key);
    if (current && current.url === url && current.token === token) {
      current.active++;
      return current;
    }
    if (current) this.retire(key, current);
    // Cache the handshake too, so concurrent first calls share one session.
    const entry: CachedSession = {
      url, token, active: 1, lastUsed: Date.now(),
      ready: this.open(url, token, clientName).catch(error => {
        this.retire(key, entry);
        throw error;
      }),
    };
    this.sessions.set(key, entry);
    return entry;
  }

  // Detach a stale session immediately, but let its last outstanding call send DELETE.
  // A late error from an old session must never evict its replacement.
  private retire(key: string, entry: CachedSession) {
    if (this.sessions.get(key) !== entry) return;
    this.sessions.delete(key);
    if (!entry.active) void this.end(entry);
  }

  private async post(url: string, token: string, body: object, session?: Session) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session.id, 'mcp-protocol-version': session.protocol } : {}),
    };
    // No traceparent header here: the undici instrumentation (telemetry.ts) injects the one
    // for its HTTP client span, so the computer's request span nests under that span.
    // Setting it too sent two values ("a, b"), which the computer couldn't parse (#64).
    let res: Response;
    try {
      res = await fetch(`${url}/mcp`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    } catch (e) {
      // Connection-phase failures: the request never reached the computer.
      throw new InstanceError('target_unavailable', `cannot reach the computer: ${(e as Error).message}`, NOT_SENT.has((e as any).cause?.code));
    }
    // Failed statuses are classified without the body: a proxy's 503 may be HTML or a JSON-RPC-looking error.
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 503) throw new InstanceError('target_unavailable', 'the computer is unavailable (HTTP 503)', true);
      return { res, msg: null };
    }
    // Bound decoded bytes even for chunked responses. The tool may already
    // have run, so never mark overflow as an unreachable (retryable) request.
    const { buf, truncated } = await readBounded(res, MAX_FRAME_BYTES);
    if (truncated) throw new InstanceError('limit_exceeded', `MCP response exceeds ${MAX_FRAME_BYTES} bytes`);
    const text = new TextDecoder().decode(buf);
    const json = text.trimStart().startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
    return { res, msg: json ? JSON.parse(json) : null };
  }

  private async open(url: string, token: string, clientName: string): Promise<Session> {
    const init = await this.post(url, token, {
      jsonrpc: '2.0', id: ++this.seq, method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: clientName, version: '1' } },
    });
    if (init.res.status === 401) throw new InstanceError('unauthenticated', 'the computer rejected its token');
    const id = init.res.headers.get('mcp-session-id');
    if (!init.res.ok || !id) throw new InstanceError('target_unavailable', `MCP initialize failed (HTTP ${init.res.status})`);
    const s: Session = { id, protocol: init.msg?.result?.protocolVersion ?? PROTOCOL };
    try {
      const { res } = await this.post(url, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, s);
      if (res.status === 401) throw new InstanceError('unauthenticated', 'the computer rejected its token');
      if (!res.ok) throw new InstanceError('target_unavailable', `MCP initialized notification failed (HTTP ${res.status})`);
      return s;
    } catch (error) {
      // The instance already allocated a session, even though the handshake failed.
      void this.deleteSession(url, token, s);
      throw error;
    }
  }

  private async end(entry: CachedSession) {
    const s = await entry.ready.catch(() => undefined);
    if (s) await this.deleteSession(entry.url, entry.token, s);
  }

  private async deleteSession(url: string, token: string, s: Session) {
    await fetch(`${url}/mcp`, {
      method: 'DELETE', headers: { authorization: `Bearer ${token}`, 'mcp-session-id': s.id, 'mcp-protocol-version': s.protocol },
    }).catch(() => undefined);
  }

  /** Call a tool on an instance; returns the MCP CallToolResult. */
  async callTool(key: string, url: string, token: string, clientName: string, name: string, args: Record<string, unknown>): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const entry = this.acquire(key, url, token, clientName);
      try {
        const s = await entry.ready;
        if (this.sessions.get(key) !== entry) throw new InstanceError('target_unavailable', 'the computer changed during initialization');
        // Also in _meta: the instance can correlate even if a proxy drops the header.
        const { traceparent, tracestate } = traceCarrier();
        const _meta = traceparent ? { traceparent, ...(tracestate ? { tracestate } : {}) } : undefined;
        const params = { name, arguments: args, ...(_meta ? { _meta } : {}) };
        const r = await this.post(url, token, { jsonrpc: '2.0', id: ++this.seq, method: 'tools/call', params }, s);
        if (r.res.status === 404 || r.res.status === 400) {
          const current = this.sessions.get(key);
          if (!current || current.url !== url || current.token !== token) {
            throw new InstanceError('target_unavailable', 'the computer changed during the call');
          }
          this.retire(key, entry);
          continue; // session gone: re-init once
        }
        // Token rejected before anything ran (e.g. a different computer now at this address).
        if (r.res.status === 401) { this.retire(key, entry); throw new InstanceError('unauthenticated', 'the computer rejected its token'); }
        if (!r.res.ok) throw new InstanceError('target_unavailable', `tool call failed (HTTP ${r.res.status})`);
        // A JSON-RPC error for a malformed call (unknown tool, invalid params) is the caller's mistake.
        if (r.msg?.error) throw new InstanceError(INVALID_REQUEST_CODES.has(r.msg.error.code) ? 'invalid_request' : 'internal', r.msg.error.message ?? 'tool call failed');
        if (!r.msg?.result) throw new InstanceError('target_unavailable', 'tool call returned no result');
        return r.msg.result;
      } finally {
        entry.active--;
        if (!entry.active) {
          entry.lastUsed = Date.now();
          if (this.sessions.get(key) !== entry) void this.end(entry);
        }
      }
    }
    throw new InstanceError('target_unavailable', 'the computer keeps dropping its MCP session');
  }
}
