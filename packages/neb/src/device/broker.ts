import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ApiError, toApiError } from '../errors.js';
import { MAX_FRAME_BYTES, type ComputerDeviceStatus, type DesktopLease, type DeviceRequest } from './protocol.js';
import { DESKTOP_TOOLS, FILE_TOOLS, SHELL_TOOLS } from './session-info.js';

interface Receipt { digest: string; pending?: Promise<unknown>; body?: Buffer }
interface Ledger { fence: number; pending: string[]; uncertain?: boolean }
const VIEWER_TOOLS = new Set(['screenshot', 'click', 'double_click', 'move', 'scroll', 'type_text', 'press_key', 'hotkey']);

/** Local authority for the reverse channel; OS lock and reservation are separate. */
export class DeviceBroker {
  private fence = 0;
  private lease: DesktopLease | null = null;
  private localOperations = 0;
  // Only one desktop operation may be in flight. A viewer frame holds the
  // reservation but cannot leave an unfinished mutation after a crash.
  private pending?: { id: string; durable: boolean };
  private viewerSequence = 0;
  private uncertain = false;
  private writes: Promise<unknown> = Promise.resolve();
  private receipts = new Map<string, Receipt>();
  private receiptBytes = 0;
  private overflowed = false;

  constructor(
    private path: string,
    private desktopAvailable: () => Promise<void>,
    private shellAvailable: () => boolean,
    private filesAvailable: () => boolean = shellAvailable,
    private toolAllowed: (name: string) => boolean = () => true,
    private additionalDesktopTools: ReadonlySet<string> = new Set(),
    private readonly receiptLimits = { count: 2048, bytes: 64 * 1024 * 1024 },
    private viewer?: () => ComputerDeviceStatus['viewer'],
  ) {}

  private requireSharedDesktop() {
    if (!this.toolAllowed('screenshot')) throw new ApiError('permission_denied', 'Desktop access is not shared by the device owner');
  }

  private requireViewer(name: string) {
    this.requireSharedDesktop();
    const capability = this.viewer?.();
    if (!capability || !VIEWER_TOOLS.has(name) || (name !== 'screenshot' && !capability.control))
      throw new ApiError('permission_denied', 'This operation is not available to the desktop viewer');
  }

  async start() {
    try {
      const state: Ledger = JSON.parse(await readFile(this.path, 'utf8'));
      if (!Number.isSafeInteger(state.fence) || state.fence < 0 || !Array.isArray(state.pending)) throw new Error('invalid lease ledger');
      this.fence = state.fence;
      this.uncertain = state.pending.length > 0 || state.uncertain === true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // A process restart never resurrects an old lease or its fencing generation.
    this.fence++;
    await this.persist();
  }

  private persist() {
    const content = JSON.stringify({ fence: this.fence, pending: this.pending?.durable ? [this.pending.id] : [], uncertain: this.uncertain });
    const task = this.writes.then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const file = await open(`${this.path}.tmp`, 'w', 0o600);
      try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
      await rename(`${this.path}.tmp`, this.path);
      if (process.platform !== 'win32') {
        const directory = await open(dirname(this.path), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      }
    });
    this.writes = task;
    return task;
  }

  current(): DesktopLease | null {
    if (this.lease && this.lease.expires_at <= Date.now() && !this.pending) this.lease = null;
    return this.lease ? { ...this.lease } : null;
  }

  /** Reserve the desktop for an existing local HTTP, MCP or streaming operation.
   * Call the returned closure when the actual operation (or socket) finishes.
   * An async acquire rechecks this count after probing the OS session.
   */
  beginLocalControl(): () => void {
    if (this.current() || this.pending || this.uncertain)
      throw new ApiError('permission_denied', 'Desktop is reserved or awaiting reconciliation');
    this.localOperations++;
    let released = false;
    return () => {
      if (!released) this.localOperations--;
      released = true;
    };
  }

  async withLocalControl<T>(work: () => Promise<T>): Promise<T> {
    const release = this.beginLocalControl();
    try { return await work(); } finally { release(); }
  }

  coordination() { return { completion_unknown: this.uncertain }; }

  private verify(owner: string, id?: string, fence?: number) {
    const lease = this.current();
    if (!lease || lease.owner !== owner || lease.id !== id || lease.fence !== fence || lease.expires_at <= Date.now())
      throw new ApiError('permission_denied', 'Acquire a current desktop lease for this caller before desktop operations');
    return lease;
  }

  // Leave room for a full-size response. Work already in flight can still
  // complete concurrently, so enforce the hard byte limit again on settlement.
  get draining() {
    return this.overflowed || this.receipts.size >= this.receiptLimits.count ||
      this.receiptBytes > Math.max(0, this.receiptLimits.bytes - MAX_FRAME_BYTES);
  }

  private settle(id: string, receipt: Receipt, body: unknown) {
    if (this.receipts.get(id) !== receipt) return; // disconnected generation
    delete receipt.pending;
    // Keep just the wire data. A rejected promise may also retain request
    // objects, stack traces and arbitrary context from the tool implementation.
    const encoded = JSON.stringify(body);
    const bytes = Buffer.byteLength(encoded);
    if (bytes > this.receiptLimits.bytes - this.receiptBytes) {
      // Existing waiters still get their result. Keep the digest to prevent
      // re-execution if another copy arrives before the channel closes.
      this.overflowed = true;
      return;
    }
    receipt.body = Buffer.from(encoded);
    this.receiptBytes += bytes;
  }

  async handle(request: DeviceRequest, execute: (name: string, args: Record<string, unknown>, caller: string) => Promise<unknown>) {
    if (!request.id || !request.caller_id) throw new ApiError('invalid_request', 'Request and caller identities are required');
    // Frames, input and viewer renewals share one lease-scoped sequence. They
    // never retain images or consume the bounded, connection-wide receipt cache.
    if (request.action === 'viewer' || (request.action === 'renew' && request.sequence !== undefined)) {
      if (this.draining) throw new ApiError('limit_exceeded', 'Device channel is reconnecting; request was not dispatched');
      this.verify(request.caller_id, request.lease_id, request.fence);
      this.requireViewer(request.action === 'viewer' ? request.name : 'screenshot');
      if (typeof request.sequence !== 'number' || !Number.isSafeInteger(request.sequence) || request.sequence <= this.viewerSequence)
        throw new ApiError('invalid_request', 'Viewer sequence must increase within the current desktop lease');
      this.viewerSequence = request.sequence;
      return this.perform(request, execute);
    }
    const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const previous = this.receipts.get(request.id);
    if (previous) {
      if (previous.digest !== digest) throw new ApiError('invalid_request', 'Request ID was already used for different work or another caller');
      if (previous.pending) return previous.pending;
      if (!previous.body) throw new ApiError('internal', 'Operation already settled; receipt unavailable, reconcile before retrying');
      const { result, error } = JSON.parse(previous.body.toString());
      if (error) throw new ApiError(error.reason, error.message, error);
      return result;
    }
    if (this.draining) throw new ApiError('limit_exceeded', 'Device channel is reconnecting; request was not dispatched');
    const operation = this.perform(request, execute);
    const receipt: Receipt = { digest, pending: operation };
    this.receipts.set(request.id, receipt);
    try {
      const result = await operation;
      this.settle(request.id, receipt, { result });
      return result;
    } catch (error) {
      this.settle(request.id, receipt, toApiError(error).toBody());
      throw error;
    }
  }

  private async perform(request: DeviceRequest, execute: (name: string, args: Record<string, unknown>, caller: string) => Promise<unknown>) {
    if (request.action === 'acquire') {
      this.requireSharedDesktop();
      if (this.uncertain) throw new ApiError('permission_denied', 'Previous desktop work has unknown completion; operator reconciliation is required');
      await this.desktopAvailable();
      this.requireSharedDesktop();
      if (this.uncertain) throw new ApiError('permission_denied', 'Previous desktop work has unknown completion; operator reconciliation is required');
      if (this.current() || this.pending || this.localOperations) throw new ApiError('permission_denied', 'Desktop is already reserved');
      const ttl = this.ttl(request.ttl_ms);
      this.viewerSequence = 0;
      this.lease = { id: randomUUID(), owner: request.caller_id, fence: ++this.fence, expires_at: Date.now() + ttl };
      await this.persist();
      return this.current();
    }
    if (request.action === 'renew') {
      this.requireSharedDesktop();
      const lease = this.verify(request.caller_id, request.lease_id, request.fence);
      await this.desktopAvailable();
      this.requireSharedDesktop();
      this.verify(request.caller_id, request.lease_id, request.fence);
      if (request.sequence !== undefined) {
        this.requireViewer('screenshot');
        if (this.uncertain) throw new ApiError('permission_denied', 'Desktop work has unknown completion; local operator reconciliation is required');
        if (request.sequence !== this.viewerSequence) throw new ApiError('invalid_request', 'Viewer renewal superseded during session check');
      }
      lease.expires_at = Date.now() + this.ttl(request.ttl_ms);
      this.lease = lease;
      return this.current();
    }
    if (request.action === 'release') {
      this.verify(request.caller_id, request.lease_id, request.fence);
      if (this.pending) throw new ApiError('permission_denied', 'Desktop work is still in flight');
      this.lease = null;
      return { released: true };
    }
    if (request.action !== 'call' && request.action !== 'viewer') throw new ApiError('invalid_request', 'Unknown device action');
    const viewer = request.action === 'viewer';
    const frame = viewer && request.name === 'screenshot';
    const desktop = DESKTOP_TOOLS.has(request.name) || this.additionalDesktopTools.has(request.name);
    const shell = SHELL_TOOLS.has(request.name);
    const files = FILE_TOOLS.has(request.name);
    if ((!desktop && !shell && !files && request.name !== 'get_session') || !this.toolAllowed(request.name)) throw new ApiError('permission_denied', 'This tool is not shared on the device channel');
    if (shell && !this.shellAvailable()) throw new ApiError('permission_denied', 'Shell access is disabled by the daemon owner');
    if (files && !this.filesAvailable()) throw new ApiError('permission_denied', 'File access is disabled by the daemon owner');
    if (desktop) {
      if (this.uncertain) throw new ApiError('permission_denied', 'Desktop work has unknown completion; local operator reconciliation is required');
      this.verify(request.caller_id, request.lease_id, request.fence);
      await this.desktopAvailable();
      // Recheck after asynchronous session probing before admitting work.
      this.verify(request.caller_id, request.lease_id, request.fence);
      if (viewer && request.sequence !== this.viewerSequence) throw new ApiError('invalid_request', 'Viewer operation superseded during session check');
      if (this.pending) throw new ApiError('rate_limited', 'A desktop operation is already in flight; wait for its receipt');
      this.pending = { id: request.id, durable: !frame };
    }
    let admitted = false;
    const mutation = desktop && !['screenshot', 'list_windows', 'get_ui_tree', 'find_element', 'get_clipboard'].includes(request.name);
    try {
      if (desktop) {
        if (!frame) await this.persist();
        if (this.uncertain) throw new ApiError('permission_denied', 'Desktop work has unknown completion; local operator reconciliation is required');
        this.verify(request.caller_id, request.lease_id, request.fence);
        if (viewer) this.requireViewer(request.name);
      }
      if (!this.toolAllowed(request.name) || (shell && !this.shellAvailable()) || (files && !this.filesAvailable()))
        throw new ApiError('permission_denied', 'This asset is no longer shared by the device owner');
      admitted = true;
      // Lease identity is verified above. Reuse one in-process MCP principal
      // across browser sessions instead of allocating a client for every tab.
      const result = await execute(request.name, request.arguments, viewer ? '__viewer__' : request.caller_id);
      if (mutation && this.ambiguous(result)) this.uncertain = true;
      if (frame) {
        // A capture may have overlapped a lock, disconnect or permission change.
        await this.desktopAvailable();
        this.verify(request.caller_id, request.lease_id, request.fence);
        this.requireViewer(request.name);
      }
      return result;
    } catch (error) {
      if (admitted && mutation) this.uncertain = true;
      throw error;
    }
    finally {
      if (desktop) { this.pending = undefined; if (!frame) await this.persist(); }
    }
  }

  private ambiguous(result: unknown) {
    const r = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> } | null;
    // A backend may fail after partially delivering a multi-step action. Error
    // labels alone do not prove no effect, so admitted mutation errors fail closed.
    return r?.isError === true;
  }

  private ttl(value: number) {
    if (!Number.isFinite(value) || value < 1000 || value > 300_000) throw new ApiError('invalid_request', 'Lease ttl_ms must be between 1000 and 300000');
    return value;
  }

  async disconnect() {
    this.lease = null;
    this.fence++;
    this.receipts.clear();
    this.receiptBytes = 0;
    this.overflowed = false;
    await this.persist();
  }
}
