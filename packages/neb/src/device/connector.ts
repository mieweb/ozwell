import { createPrivateKey, createPublicKey, generateKeyPairSync, hash, sign } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import WebSocket from 'ws';
import { toApiError } from '../errors.js';
import { DeviceBroker } from './broker.js';
import { writeDeviceState } from './state-file.js';
import { DEVICE_PROTOCOL, HEARTBEAT_MS, MAX_FRAME_BYTES, deviceHelloPayload, type ComputerDeviceStatus, type DeviceRequest, type DeviceResult, type OrchestratorFrame } from './protocol.js';

interface Identity { origin: string; private_key: string; public_key: string; device_id?: string; connect_url?: string; pairing_key_digest?: string }
export interface ConnectorRuntime {
  broker: DeviceBroker;
  log: { info(fields: object, message: string): void };
  status(): Promise<Omit<ComputerDeviceStatus, 'lease' | 'coordination'>>;
  call(name: string, args: Record<string, unknown>, caller: string): Promise<unknown>;
  assertSafe?(): void;
  close?(): Promise<void>;
}

interface Options {
  url?: string;
  stateFile: string;
  enrollmentTokenFile?: string;
  promptEnrollmentKey?: (origin: string) => Promise<string>;
  name?: string;
  runtime: ConnectorRuntime;
}

/** Own the daemon's fencing ledger, with an optional outbound Orchestrator channel. */
export class DeviceConnector {
  private identity!: Identity;
  private socket?: WebSocket;
  private stopped = false;
  private ready = false;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private lockOwned = false;
  private brokerStarted = false;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private retryAttempt = 0;
  private broker: DeviceBroker;
  constructor(private options: Options) {
    this.broker = options.runtime.broker;
  }

  async start(pairingKey?: string) {
    if (this.starting || this.stopped) throw new Error('Device connector already started or stopped');
    this.starting = this.startOnce(pairingKey);
    try { await this.starting; } catch (error) { await this.stop(); throw error; }
  }

  private async startOnce(pairingKey?: string) {
    const base = this.options.url ? new URL(this.options.url) : undefined;
    if (base && (base.username || base.password || base.search || base.hash || base.pathname !== '/')) throw new Error('Orchestrator URL must be an origin without credentials, path or query');
    if (base && base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))
      throw new Error('Device connections require HTTPS, except for loopback local testing');
    await mkdir(dirname(this.options.stateFile), { recursive: true, mode: 0o700 });
    const lock = `${this.options.stateFile}.lock`;
    try {
      const handle = await open(lock, 'wx', 0o600);
      this.lockOwned = true;
      try { await handle.writeFile(String(process.pid)); } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Reclaiming by PID/unlink races another process acquiring the same path.
      // Operator recovery after a crash is explicit until an OS-backed lock is used.
      throw new Error(`Connector identity is locked (${lock}). Stop its daemon before removing a stale lock; use a separate state file for another session.`);
    }
    // Local HTTP/MCP and the outbound channel share the same fencing state.
    // Restore it under the identity lock before pairing or admitting either transport.
    if (this.stopped) return;
    await this.broker.start();
    this.brokerStarted = true;
    if (base && !this.stopped) {
      try { this.identity = JSON.parse(await readFile(this.options.stateFile, 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const pair = generateKeyPairSync('ed25519');
        this.identity = { origin: base.origin, public_key: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
        await this.save();
      }
      if (this.identity.origin !== base.origin) throw new Error('Connector identity belongs to a different orchestrator; use a new state file to enroll elsewhere');
      const privateKey = createPrivateKey(this.identity.private_key);
      if (privateKey.asymmetricKeyType !== 'ed25519' || createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString() !== this.identity.public_key)
        throw new Error('Connector identity has an invalid or mismatched Ed25519 key');
      const linkDigest = pairingKey && hash('sha256', pairingKey);
      if (this.identity.device_id && linkDigest && this.identity.pairing_key_digest !== linkDigest)
        throw new Error(`This Neb identity is already paired. Reconnect with npx ozwell neb --orchestrator ${base.origin} or choose a separate --connector-state-file for another identity.`);
      if (!this.identity.device_id && !this.stopped) {
        const token = pairingKey ?? (this.options.enrollmentTokenFile
          ? (await readFile(this.options.enrollmentTokenFile, 'utf8')).trim()
          : await this.options.promptEnrollmentKey?.(base.origin));
        if (this.stopped) return;
        if (!token) throw new Error('First connection requires a one-time key. Supply a non-empty --enrollment-token-file for unattended pairing.');
        const response = await fetch(new URL('/device/v1/enroll', base), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, public_key: this.identity.public_key, name: this.options.name ?? hostname() }),
          signal: AbortSignal.timeout(15_000), redirect: 'error',
        });
        if (response.status === 401) throw new Error('The enrollment key is invalid, expired, or already used. Get a new key from your Orchestrator and run Neb again.');
        if (!response.ok) throw new Error(`Device enrollment failed (HTTP ${response.status})`);
        const enrollment = await response.json() as { device_id: string; connect_url: string };
        if (typeof enrollment.device_id !== 'string' || !enrollment.device_id) throw new Error('Enrollment did not return a device identity');
        const channel = new URL(enrollment.connect_url, base);
        if (!['ws:', 'wss:'].includes(channel.protocol) || channel.host !== base.host || (base.protocol === 'https:' && channel.protocol !== 'wss:') || channel.username || channel.password)
          throw new Error('Enrollment returned an untrusted connector endpoint');
        this.identity.device_id = enrollment.device_id;
        this.identity.connect_url = channel.href;
        this.identity.pairing_key_digest = hash('sha256', token);
        await this.save();
      }
      this.connect();
    }
  }

  private async save() {
    await writeDeviceState(this.options.stateFile, JSON.stringify(this.identity));
  }

  private connect() {
    if (this.stopped) return;
    const endpoint = new URL(this.identity.connect_url || '/device/v1/connect', this.identity.origin);
    if (endpoint.protocol === 'http:') endpoint.protocol = 'ws:';
    if (endpoint.protocol === 'https:') endpoint.protocol = 'wss:';
    endpoint.searchParams.set('device_id', this.identity.device_id!);
    const socket = this.socket = new WebSocket(endpoint, { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: 10_000 });
    let lastMessage = Date.now();
    let responding = 0;
    socket.on('pong', () => { lastMessage = Date.now(); });
    socket.on('error', () => { /* close schedules a bounded retry without credential-bearing logs. */ });
    socket.on('message', (raw) => {
      lastMessage = Date.now();
      void (async () => {
        if (this.socket !== socket || this.stopped || socket.readyState !== WebSocket.OPEN) return;
        this.options.runtime.assertSafe?.();
        const frame = JSON.parse(raw.toString()) as OrchestratorFrame;
        if (frame.type === 'challenge') {
          if (typeof frame.nonce !== 'string' || frame.nonce.length > 512) throw new Error('Invalid connector challenge');
          this.send(socket, { type: 'hello', protocol: DEVICE_PROTOCOL, device_id: this.identity.device_id,
            signature: sign(null, Buffer.from(deviceHelloPayload(this.identity.device_id!, frame.nonce)), this.identity.private_key).toString('base64url') });
        } else if (frame.type === 'ready') {
          if (frame.device_id !== this.identity.device_id) throw new Error('Unexpected connected identity');
          this.ready = true;
          this.retryAttempt = 0;
          this.options.runtime.log.info({ event: 'neb.channel.connected', device_id: this.identity.device_id, orchestrator: this.identity.origin, host: hostname() }, `Signal acquired… dropping you at ${hostname()}… jack in.`);
          await this.sendStatus();
        } else if (frame.type === 'request' && this.ready) {
          // Count every response on this socket, including duplicate waiters.
          // A normal WebSocket close flushes all frames queued before it.
          responding++;
          try {
            await this.respond(socket, frame);
          } finally {
            responding--;
            if (!responding && this.socket === socket && this.broker.draining) {
              this.ready = false;
              socket.close(1000, 'Rotating device receipts');
            }
          }
          // Inventory is sent on the heartbeat and lease changes. Screen refreshes
          // should not enumerate tools or write an inventory row for every image.
          if (this.socket === socket && !this.broker.draining &&
              (frame.action !== 'viewer' || this.broker.coordination().completion_unknown)) await this.sendStatus();
        }
      })().catch(() => socket.close(1008, 'Invalid device protocol'));
    });
    socket.on('open', () => {
      this.heartbeat = setInterval(() => {
        if (Date.now() - lastMessage > HEARTBEAT_MS * 3) { socket.terminate(); return; }
        if (socket.readyState === WebSocket.OPEN) socket.ping();
        if (this.ready) void this.sendStatus().catch(() => socket.close(1011, 'Status unavailable'));
      }, HEARTBEAT_MS);
      this.heartbeat.unref();
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.ready = false;
      clearInterval(this.heartbeat);
      this.options.runtime.log.info({ event: 'neb.channel.disconnected', device_id: this.identity.device_id }, 'Dream is gone from me — remote signal lost.');
      // stop() flushes the broker before releasing its identity lock.
      if (this.stopped) return;
      void this.broker.disconnect().catch(() => { this.stopped = true; });
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.retryAttempt++, 6)) + Math.random() * 1000;
      this.retry = setTimeout(() => this.connect(), delay); this.retry.unref();
    });
  }

  private async respond(socket: WebSocket, frame: DeviceRequest) {
    const response: DeviceResult = { type: 'result', id: frame.id };
    try {
      response.result = await this.broker.handle(frame, (name, args, caller) => this.options.runtime.call(name, args, caller));
    } catch (error) {
      const e = toApiError(error);
      response.error = { reason: e.reason, message: e.message };
    }
    if (socket.readyState !== WebSocket.OPEN || this.socket !== socket) return;
    if (this.broker.draining) response.draining = true;
    try {
      this.send(socket, response);
    } catch {
      // The tool may already have run. If even this small receipt cannot fit,
      // the socket closes and the hub fails pending work as completion_unknown.
      this.send(socket, { type: 'result', id: frame.id, draining: response.draining,
        error: { reason: 'completion_unknown', message: 'Device response could not be sent; reconcile before retrying' } });
    }
  }

  private send(socket: WebSocket, value: unknown) {
    const data = JSON.stringify(value);
    if (socket.bufferedAmount + Buffer.byteLength(data) > MAX_FRAME_BYTES)
      throw new Error('Device response exceeds the bounded channel buffer');
    socket.send(data);
  }

  private async sendStatus() {
    const socket = this.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN || this.broker.draining) return;
    const status = { ...await this.options.runtime.status(), lease: this.broker.current(), coordination: this.broker.coordination() };
    if (this.ready && this.socket === socket && socket.readyState === WebSocket.OPEN && !this.broker.draining)
      this.send(socket, { type: 'status', status });
  }

  stop(): Promise<void> {
    return this.stopping ??= this.stopOnce();
  }

  private async stopOnce() {
    this.stopped = true; this.ready = false;
    clearTimeout(this.retry); clearInterval(this.heartbeat);
    this.socket?.close();
    // Never release the lock while a pairing request can still save its identity.
    await this.starting?.catch(() => undefined);
    if (!this.lockOwned) return;
    // Closing MCP rejects callers before their backend callbacks have finished.
    // Keep the transport alive until admitted desktop work and its ledger writes settle.
    if (this.brokerStarted) await this.broker.stop();
    await this.options.runtime.close?.();
    this.releaseLock();
  }

  private releaseLock() {
    if (!this.lockOwned) return;
    this.lockOwned = false;
    try { unlinkSync(`${this.options.stateFile}.lock`); } catch { /* Leave a failed lock cleanup for explicit local recovery. */ }
  }

  /** EMP: no close handshake and no reconnect. In-flight ledger entries survive exit. */
  sever() {
    this.stopped = true; this.ready = false;
    clearTimeout(this.retry); clearInterval(this.heartbeat);
    this.socket?.terminate();
    this.releaseLock();
  }
}
