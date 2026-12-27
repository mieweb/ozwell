import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { join, posix } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { FsSafeError, type Root } from '@openclaw/fs-safe';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError, toApiError } from '../errors.js';
import type { AppContext } from '../server.js';
import { runCommand, validateCommandArgs, type ExecRequest } from '../process/exec.js';
import { MAX_WAIT_MS, jobsFor, summarize, type JobOffsets, type JobView } from '../process/jobs.js';
import { loadPty } from '../process/pty.js';
import { filePath, parseRange, removeTreeByEntry, signedUrl, verifySignature, withFiles, type SignMethod } from '../fs/index.js';
import { deriveKey, generateToken } from '../auth/token.js';
import { errors, execResult, fsPath, fsStat, jobSummary, jobView, media, ok, prop, record, upload } from './schemas.js';
import { eventStreams, openSse } from './sse.js';
import { hasAsset } from '../neb/assets.js';

const MAX_UPLOAD = 2 * 1024 * 1024 * 1024;
const MAX_STREAM_BUFFER = 1 << 20;
const RESULT_CHUNK = 64 * 1024;

/** A completed POST body is normal. Only losing the response cancels the command. */
export async function streamCommand(res: FastifyReply['raw'], body: ExecRequest, display?: string) {
  const ac = new AbortController();
  const closed = () => ac.signal.aborted || res.destroyed || res.closed || res.writableEnded;
  const disconnected = () => { if (!res.writableFinished) ac.abort(); };
  const drop = () => {
    ac.abort();
    if (!res.destroyed) res.destroy();
  };
  const waitForWriter = async (pending: Promise<unknown>) => {
    const timeout = setTimeout(drop, 30_000).unref();
    try { await pending; } finally { clearTimeout(timeout); }
  };
  const write = (data: string | Buffer) => {
    if (closed()) return;
    if (res.writableLength + Buffer.byteLength(data) > MAX_STREAM_BUFFER) return drop();
    try { res.write(data); } catch { drop(); }
  };
  if (closed() || res.socket?.destroyed) return;
  res.once('close', disconnected);
  res.once('error', drop);
  try {
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    let terminal;
    try {
      const exit = await runCommand(body, display, chunk => {
        if ('stream' in chunk && !closed()) write(JSON.stringify(chunk) + '\n');
      }, ac.signal);
      terminal = { exit };
    } catch (error) {
      terminal = toApiError(error).toBody();
    }
    if (closed()) return;
    // The final result repeats the captured output and can exceed the queue
    // budget even for a fast reader. Drain it in bounded pieces as one line.
    const line = Buffer.from(JSON.stringify(terminal) + '\n');
    for (let i = 0; i < line.length; i += RESULT_CHUNK) {
      if (res.writableNeedDrain) await waitForWriter(once(res, 'drain', { signal: ac.signal }));
      if (closed()) return;
      write(line.subarray(i, i + RESULT_CHUNK));
    }
    if (!closed()) {
      res.end();
      await waitForWriter(finished(res, { cleanup: true, signal: ac.signal }));
    }
  } catch {
    drop();
  } finally {
    res.off('close', disconnected);
    res.off('error', drop);
  }
}

function statEntry(path: string, st: Awaited<ReturnType<Root['stat']>>) {
  const type = st.isSymbolicLink ? 'symlink' : st.isDirectory ? 'directory' : st.isFile ? 'file' : 'other';
  return { path, type, size: st.size, mode: (st.mode & 0o7777).toString(8), mtime: new Date(st.mtimeMs).toISOString() };
}

async function sendFile(req: FastifyRequest, reply: FastifyReply, files: Root, path: string) {
  // Stream from the very handle that passed admission, including for ranges.
  const { handle, stat } = await files.open(path);
  const range = parseRange(req.headers.range, stat.size);
  reply.header('accept-ranges', 'bytes').header('last-modified', stat.mtime.toUTCString());
  if (range === 'invalid') {
    await handle.close();
    return reply.code(416).header('content-range', `bytes */${stat.size}`).send(new ApiError('invalid_request', 'range not satisfiable').toBody());
  }
  if (range) reply.code(206).header('content-range', `bytes ${range.start}-${range.end}/${stat.size}`);
  reply.header('content-type', 'application/octet-stream').header('content-length', range ? range.end - range.start + 1 : stat.size);
  return reply.send(handle.createReadStream(range ?? {}));
}

/** Stage untrusted streams privately. Only publish verified bytes through the retained root. */
async function receiveFile(body: unknown, raw: Readable, files: Root, path: string, sha256?: string) {
  const hash = createHash('sha256');
  let size = 0;
  const src: Readable = body instanceof Readable ? body : Buffer.isBuffer(body) ? Readable.from([body]) : typeof body === 'string' ? Readable.from([Buffer.from(body)]) : body && typeof body === 'object' ? Readable.from([Buffer.from(JSON.stringify(body))]) : raw;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > MAX_UPLOAD) return cb(new ApiError('limit_exceeded', 'upload too large'));
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const staging = await mkdtemp(join(tmpdir(), 'neb-upload-'));
  const tmp = join(staging, 'data');
  try {
    await pipeline(src, meter, createWriteStream(tmp, { mode: 0o600, flags: 'wx' }));
    const digest = hash.digest('hex');
    if (sha256 && sha256.toLowerCase() !== digest) throw new ApiError('checksum_mismatch', `sha256 mismatch: expected ${sha256}, got ${digest}`);
    await files.copyIn(path, tmp, { maxBytes: MAX_UPLOAD, sourceHardlinks: 'reject' });
    return { path: join(files.rootDir, path), size, sha256: digest };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export default async function execRoutes(app: FastifyInstance, ctx: AppContext) {
  const { config, desktop } = ctx;
  // Old grants used absolute host paths. Never reinterpret them (or a grant
  // issued for another sharing root) in the root-relative namespace.
  const signKey = deriveKey(ctx.token ?? 'auth-disabled:' + generateToken(), 'files-v2:' + config.fsRoot);
  const gate = async () => {
    if (!config.exec) throw new ApiError('permission_denied', 'process and filesystem APIs are disabled (OZWELL_COMPUTER_EXEC=false)');
  };
  const display = desktop.kind === 'x11' && hasAsset(config, 'desktop') ? desktop.displayName : undefined;
  const jobs = jobsFor(config, desktop);

  // Raw uploads: accept any content type as a stream.
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  app.post('/api/v1/exec', {
    preHandler: gate,
    schema: {
      tags: ['exec'], summary: 'Run a command',
      description: 'Runs a non-interactive command and returns its output. With wait_ms it runs as a background job: 200 with the job if it ' +
        'finished in time, else 202 with a running job to poll via /exec/jobs/{id}. With ?stream=1 the response is NDJSON: ' +
        '{stream, data} chunks then {exit: result}. Disabled when OZWELL_COMPUTER_EXEC=false.',
      querystring: { type: 'object', properties: { stream: prop('string', 'Stream output as NDJSON when 1 or true') } },
      body: {
        type: 'object', required: ['cmd'], additionalProperties: false,
        properties: {
          cmd: prop('string', 'Executable, or a shell command line when args is empty (/bin/sh on POSIX, PowerShell on Windows)', { minLength: 1 }),
          args: prop('array', 'Literal arguments for direct execution. A nonempty array is incompatible with shell=true.', { items: { type: 'string' } }),
          cwd: prop('string', 'Working directory'),
          env: prop('object', 'Extra environment variables', { additionalProperties: { type: 'string' } }),
          timeout_ms: prop('integer', 'Kill the process group after this long (default 60 s; 1 h for jobs)', { minimum: 1 }),
          stdin: prop('string', 'Text fed to standard input'),
          shell: prop('boolean', 'Use the platform shell (/bin/sh or PowerShell) for a complete command line, or false for direct execution. Omit args or pass [] with shell=true.'),
          wait_ms: prop('integer', `Run as a background job and wait up to this long for it (max ${MAX_WAIT_MS})`, { minimum: 0, maximum: MAX_WAIT_MS }),
        },
      },
      response: {
        200: {
          description: 'The command finished: its result, the job view when wait_ms was given, or an NDJSON stream with ?stream=1',
          content: {
            'application/json': { schema: { oneOf: [execResult, jobView] } },
            'application/x-ndjson': { schema: { type: 'string' } },
          },
        },
        202: { ...jobView, description: 'Still running after wait_ms; poll /exec/jobs/{job_id}' },
        ...errors,
      },
    },
  }, async (req, reply) => {
    const body = req.body as ExecRequest & { wait_ms?: number };
    // Reject ambiguous input before hijacking the response for a 200 stream.
    validateCommandArgs(body);
    const stream = ['1', 'true'].includes((req.query as any).stream);
    if (body.wait_ms !== undefined && !stream) {
      // Wait, then hand off: 200 with the result if it finished, else 202 with a job to poll.
      const id = await jobs.start({ command: body.cmd, args: body.args, shell: body.shell, cwd: body.cwd, env: body.env, timeout_ms: body.timeout_ms, stdin: body.stdin });
      const v = await jobs.wait(id, body.wait_ms);
      return reply.code(v.state === 'running' ? 202 : 200).send(v);
    }
    if (!stream) return runCommand(body, display);
    reply.hijack();
    if (req.raw.socket?.destroyed) return;
    await streamCommand(reply.raw, body, display);
  });

  app.get('/api/v1/exec/jobs', {
    preHandler: gate,
    schema: {
      tags: ['exec'], summary: 'List background commands, newest first',
      description: 'Every job still on disk (finished jobs are kept for 24 h), without output. Starts, finishes and removals are also '
        + 'published on /api/v1/events as `job` and `job.removed` events.',
      response: { 200: record('The jobs', { jobs: prop('array', 'Jobs, newest first', { items: jobSummary }) }), ...errors },
    },
  }, async () => ({ jobs: await jobs.list() }));
  const jobParams = { type: 'object', properties: { id: prop('string', 'Job id (j-xxxxxxxxxxxx) from POST /api/v1/exec or GET /api/v1/exec/jobs') }, required: ['id'] };
  const offsetProps = {
    stdout_offset: prop('integer', 'Return stdout from this byte offset (from a previous view)', { minimum: 0 }),
    stderr_offset: prop('integer', 'Return stderr from this byte offset (from a previous view)', { minimum: 0 }),
  };
  app.get('/api/v1/exec/jobs/:id', {
    preHandler: gate,
    schema: {
      tags: ['exec'], summary: 'Wait for a background command and read its output', params: jobParams,
      description: 'Returns as soon as the job finishes or wait_ms elapses. Jobs survive server restarts and are kept for 24 h after finishing.',
      querystring: {
        type: 'object',
        properties: {
          wait_ms: prop('integer', 'How long to wait for the job to finish (default 0)', { minimum: 0, maximum: MAX_WAIT_MS }),
          ...offsetProps,
        },
      },
      response: { 200: jobView, ...errors },
    },
  }, async (req) => {
    const q = req.query as { wait_ms?: number; stdout_offset?: number; stderr_offset?: number };
    return jobs.wait((req.params as any).id, q.wait_ms ?? 0, { stdout: q.stdout_offset, stderr: q.stderr_offset });
  });
  const streamRoute = '/api/v1/exec/jobs/:id/stream';
  type Emit = (kind: 'output' | 'state' | 'end', data: Partial<JobView>) => void;
  /** Emit a job's new output and state changes until it stops, then `end` with its summary (unless aborted). */
  const relay = async (id: string, offsets: JobOffsets, signal: AbortSignal, drained: (signal: AbortSignal) => Promise<void>, emit: Emit) => {
    let last: JobView | null = null;
    for await (const v of jobs.follow(id, offsets, signal)) {
      const { stdout, stderr, stdout_offset, stderr_offset, truncated } = v;
      if (stdout || stderr || truncated) emit('output', { stdout, stderr, stdout_offset, stderr_offset, truncated });
      if (v.state !== last?.state) emit('state', summarize(v));
      last = v;
      await drained(signal);
    }
    if (signal.aborted || !last) return;
    emit('end', summarize(last));
  };
  app.get(streamRoute, {
    preHandler: gate,
    schema: {
      tags: ['exec'], summary: 'Stream a background command\'s output as server-sent events',
      description: 'Tails stdout/stderr from the given offsets. `output` events carry {stdout, stderr, stdout_offset, stderr_offset, truncated} '
        + 'with an event id of `<stdout_offset>-<stderr_offset>`; a `Last-Event-ID` header in that form overrides the query offsets, so '
        + 'EventSource reconnects resume where they left off. `state` events carry the job summary when its state changes. When the job '
        + 'is no longer running, a final `end` event with the summary is sent and the stream closes.',
      params: jobParams,
      querystring: { type: 'object', properties: offsetProps },
      response: { 200: media('An event stream that ends with the job', ['text/event-stream'], { type: 'string' }), ...errors },
    },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { stdout_offset?: number; stderr_offset?: number };
    const resume = /^(\d+)-(\d+)$/.exec(String(req.headers['last-event-id'] ?? ''));
    const offsets = resume ? { stdout: Number(resume[1]), stderr: Number(resume[2]) } : { stdout: q.stdout_offset, stderr: q.stderr_offset };
    await jobs.summary(id); // 404 before the stream opens
    const { send, drained, signal, end } = openSse(reply, streamRoute);
    // A read that fails mid-stream (e.g. the job was pruned) just ends it; EventSource reconnects from its last id.
    await relay(id, offsets, signal, drained, (kind, data) =>
      send(kind, data, kind === 'output' ? `${data.stdout_offset}-${data.stderr_offset}` : undefined)).catch(() => undefined);
    if (!signal.aborted) end();
  });

  // The job each /api/v1/events stream currently carries output for, by stream_id.
  const followers = new Map<string, AbortController>();
  app.put('/api/v1/events/:stream_id/job', {
    preHandler: gate,
    schema: {
      tags: ['exec'], summary: 'Carry a background command\'s output on an event stream',
      description: 'Makes the /api/v1/events stream with this `stream_id` (from its `hello` event) tail one job, replacing any job it '
        + 'carried before; `job_id: null` stops. The stream then gets `job.output` events {job_id, stdout, stderr, stdout_offset, '
        + 'stderr_offset, truncated}, `job.state` with the job summary when its state changes, and `job.end` with the final summary '
        + 'once the job is no longer running. Each event also carries the `tag` given here. A reconnected stream has a new '
        + '`stream_id`, so subscribe again with the last offsets received.',
      params: {
        type: 'object', required: ['stream_id'],
        properties: { stream_id: prop('string', 'The `stream_id` from the stream\'s `hello` event') },
      },
      body: {
        type: 'object', required: ['job_id'], additionalProperties: false,
        properties: {
          job_id: prop(['string', 'null'], 'Job id (j-xxxxxxxxxxxx) to tail, or null to stop'),
          ...offsetProps,
          tag: prop('string', 'Echoed in this subscription\'s events, to tell them from an earlier subscription\'s', { maxLength: 64 }),
        },
      },
      response: { 200: ok, ...errors },
    },
  }, async (req) => {
    const { stream_id } = req.params as { stream_id: string };
    const b = req.body as { job_id: string | null; stdout_offset?: number; stderr_offset?: number; tag?: string };
    const stream = eventStreams.get(stream_id);
    if (!stream) throw new ApiError('target_unavailable', `no event stream ${stream_id}`);
    followers.get(stream_id)?.abort();
    followers.delete(stream_id);
    const { job_id, tag } = b;
    if (job_id === null) return { ok: true };
    const ac = new AbortController();
    followers.set(stream_id, ac);
    const signal = AbortSignal.any([stream.signal, ac.signal]);
    const done = () => { if (followers.get(stream_id) === ac) followers.delete(stream_id); };
    await jobs.summary(job_id).catch((e) => { done(); throw e; });
    void relay(job_id, { stdout: b.stdout_offset, stderr: b.stderr_offset }, signal, stream.drained, (kind, data) =>
      stream.send(`job.${kind}`, kind === 'output' ? { job_id, ...data, tag } : { ...data, tag }))
      // Close the shared stream so the viewer reconnects and resubscribes (or sees the job is gone).
      .catch(() => { if (!signal.aborted) stream.end(); })
      .finally(done);
    return { ok: true };
  });
  app.delete('/api/v1/exec/jobs/:id', {
    preHandler: gate,
    schema: {
      tags: ['exec'], summary: 'Cancel a background command', params: jobParams,
      description: 'Requests termination of the running process group and waits up to 2 s for confirmation. ' +
        'Check the returned state. Legacy Linux shell jobs do not support cancellation.',
      response: { 200: jobView, ...errors },
    },
  }, async (req) => jobs.cancel((req.params as any).id));

  app.get('/api/v1/pty', { websocket: true, preHandler: gate, schema: { hide: true } }, async (socket, req) => {
    const pty = await loadPty();
    if (socket.readyState !== 1) return;
    if (!pty) {
      socket.send(JSON.stringify(new ApiError('feature_unsupported', 'node-pty is not installed', { feature: 'pty' }).toBody()));
      socket.close(1011);
      return;
    }
    const q = req.query as Record<string, string>;
    const shell = q.shell || (process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/bash');
    const term = pty.spawn(shell, [], {
      name: 'xterm-256color', cols: Number(q.cols) || 80, rows: Number(q.rows) || 24,
      cwd: q.cwd || process.env.HOME || process.env.USERPROFILE || '/', env: { ...process.env, ...(display ? { DISPLAY: display } : {}), TERM: 'xterm-256color' },
    });
    let done = false;
    const input = (data: Buffer, isBinary: boolean) => {
      if (done) return;
      const s = data.toString('utf8');
      if (!isBinary && s.startsWith('{"resize"')) {
        try {
          const { resize } = JSON.parse(s);
          if (Array.isArray(resize)) term.resize(Math.max(1, resize[0] | 0), Math.max(1, resize[1] | 0));
          return;
        } catch { /* fallthrough: treat as input */ }
      }
      term.write(s);
    };
    const cleanup = (kill: boolean) => {
      if (done) return;
      done = true;
      socket.off('message', input);
      dataSubscription.dispose();
      exitSubscription.dispose();
      if (kill) { try { term.kill(); } catch { /* already gone */ } }
    };
    const drop = () => {
      if (done) return;
      cleanup(true);
      socket.terminate();
    };
    const send = (data: string) => {
      if (done || socket.readyState !== 1) return;
      if (socket.bufferedAmount + Buffer.byteLength(data) > MAX_STREAM_BUFFER) return drop();
      try { socket.send(data, error => { if (error) drop(); }); } catch { drop(); }
    };
    const dataSubscription = term.onData(send);
    const exitSubscription = term.onExit(({ exitCode }: { exitCode: number }) => {
      send(JSON.stringify({ exit: exitCode }));
      if (done) return;
      cleanup(false);
      if (socket.readyState === 1) socket.close(1000);
    });
    socket.on('message', input);
    socket.once('close', () => cleanup(true));
    socket.once('error', drop);
  });

  const pathQuery = {
    type: 'object', required: ['path'],
    properties: {
      path: fsPath,
      sha256: prop('string', 'Expected SHA-256 (hex) of the upload; a mismatch fails with checksum_mismatch and nothing is written'),
      recursive: prop('string', 'Delete a directory and its contents when 1 or true'),
    },
  };
  const fileContent = (description: string) => media(description, ['application/octet-stream'], undefined, {
    headers: { 'accept-ranges': prop('string', 'Always bytes'), 'last-modified': prop('string', 'File modification time') },
  });

  app.get('/api/v1/fs', {
    preHandler: gate,
    schema: {
      tags: ['fs'], summary: 'Stat a path or list a directory', querystring: pathQuery,
      description: 'Returns the entry; directories also include their sorted entries. Only path is used.',
      response: { 200: fsStat, ...errors },
    },
  }, async (req) => {
    const path = filePath((req.query as any).path);
    return withFiles(config, async files => {
      const info = statEntry(join(files.rootDir, path), await files.stat(path));
      if (info.type !== 'directory') return info;
      const entries = [];
      for await (const entry of files.entries(path, { order: 'sorted', symlinks: 'reject' })) {
        entries.push({ name: entry.name, ...statEntry(join(info.path, entry.name), entry) });
      }
      return { ...info, entries };
    });
  });

  app.get('/api/v1/fs/content', {
    preHandler: gate,
    schema: {
      tags: ['fs'], summary: 'Download a file', querystring: pathQuery,
      description: 'Streams a regular file. Supports a single Range: bytes=start-end header. Only path is used.',
      response: {
        200: fileContent('The whole file'),
        206: fileContent('The requested byte range (see Content-Range)'),
        ...errors,
      },
    },
  }, async (req, reply) =>
    withFiles(config, files => sendFile(req, reply, files, filePath((req.query as any).path))));

  app.put('/api/v1/fs/content', {
    preHandler: gate, bodyLimit: MAX_UPLOAD,
    schema: {
      tags: ['fs'], summary: 'Upload a file', querystring: pathQuery,
      description: 'The request body (up to 2 GiB) is written atomically to path, creating parent directories. Optionally verified against sha256. ' +
        'Send application/octet-stream (or any type without a built-in parser) to write the bytes unchanged; ' +
        'application/json bodies are parsed and re-serialized, and text/plain is decoded as UTF-8.',
      response: { 200: upload, ...errors },
    },
    // Documentation only: a body schema would make Fastify validate the upload stream.
    config: {
      swaggerTransform: ({ schema, url }) => ({
        schema: { ...schema, body: { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary', description: 'File contents' } } } } },
        url,
      }),
    },
  }, async (req) => {
    const q = req.query as any;
    return withFiles(config, files => receiveFile(req.body, req.raw, files, filePath(q.path), q.sha256));
  });

  app.delete('/api/v1/fs', {
    preHandler: gate,
    schema: {
      tags: ['fs'], summary: 'Delete a file or directory', querystring: pathQuery,
      description: 'Directories require recursive=1.',
      response: { 200: ok, ...errors },
    },
  }, async (req) => {
    const q = req.query as any;
    const path = filePath(q.path);
    if (path === '.') throw new ApiError('permission_denied', 'cannot remove the shared directory');
    const recursive = q.recursive === '1' || q.recursive === 'true';
    await withFiles(config, async files => {
      const info = await files.stat(path);
      if (info.isDirectory && !recursive) throw new ApiError('invalid_request', 'path is a directory; pass recursive=1 to delete it');
      if (info.isDirectory && process.platform === 'win32') return removeTreeByEntry(files, path, info);
      await files.remove(path, { recursive: info.isDirectory });
    });
    return { ok: true };
  });

  app.post('/api/v1/fs/move', {
    preHandler: gate,
    schema: {
      tags: ['fs'], summary: 'Move or rename a path', description: 'Creates the destination\'s parent directories.',
      body: { type: 'object', required: ['from', 'to'], properties: { from: { ...fsPath, description: 'Existing path' }, to: { ...fsPath, description: 'New path' } } },
      response: { 200: ok, ...errors },
    },
  }, async (req) => {
    const b = req.body as { from: string; to: string };
    const from = filePath(b.from), to = filePath(b.to);
    if (from === '.' || to === '.') throw new ApiError('permission_denied', 'cannot move or replace the shared directory');
    await withFiles(config, async files => {
      if (posix.dirname(to) !== '.') await files.mkdir(posix.dirname(to));
      await files.move(from, to, { overwrite: true });
    });
    return { ok: true };
  });

  app.post('/api/v1/fs/mkdir', {
    preHandler: gate,
    schema: {
      tags: ['fs'], summary: 'Create a directory', description: 'Creates parents as needed; succeeds if it already exists.',
      body: { type: 'object', required: ['path'], properties: { path: fsPath } },
      response: { 200: ok, ...errors },
    },
  }, async (req) => {
    await withFiles(config, files => files.mkdir(filePath((req.body as any).path)));
    return { ok: true };
  });

  app.post('/api/v1/fs/sign', {
    preHandler: gate,
    schema: {
      tags: ['fs'], summary: 'Create a signed URL for a file',
      description: 'The URL downloads (GET) or uploads (PUT, raw body, optional ?sha256=) the file without any other credentials until it expires.',
      body: {
        type: 'object', required: ['path'],
        properties: {
          path: fsPath,
          method: prop('string', 'What the URL allows (default GET)', { enum: ['GET', 'PUT'] }),
          ttl_s: prop('integer', 'Lifetime in seconds (default 3600)', { minimum: 1, maximum: 7 * 86400 }),
        },
      },
      response: {
        200: record('A signed URL', {
          url: prop('string', 'Server-relative URL (/files/...?exp=...&sig=...)'),
          expires_at: prop('integer', 'Expiry (seconds since epoch)'),
          method: prop('string', 'The method the URL is valid for', { enum: ['GET', 'PUT'] }),
        }),
        ...errors,
      },
    },
  }, async (req) => {
    const b = req.body as { path: string; method?: SignMethod; ttl_s?: number };
    const path = filePath(b.path);
    // Missing destinations are valid for uploads. Every redemption rechecks the path.
    await withFiles(config, async files => {
      try { await files.stat(path); } catch (error) {
        if (!(error instanceof FsSafeError && error.code === 'not-found')) throw error;
      }
    });
    const method = b.method ?? 'GET';
    return { ...signedUrl(signKey, method, posix.join('/', path), b.ttl_s ?? 3600), method };
  });

  const filesHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    await gate();
    const method: SignMethod = req.method === 'PUT' ? 'PUT' : 'GET';
    // Fastify already decoded the wildcard. A second decode changes literal percent escapes.
    const path = '/' + (req.params as { '*': string })['*'];
    const q = req.query as any;
    if (!verifySignature(signKey, method, path, Number(q.exp), q.sig)) {
      return reply.code(403).send(new ApiError('permission_denied', 'invalid or expired signature').toBody());
    }
    const relative = filePath(path);
    if (method === 'PUT') return withFiles(config, files => receiveFile(req.body, req.raw, files, relative, q.sha256));
    return withFiles(config, files => sendFile(req, reply, files, relative));
  };
  app.get('/files/*', { schema: { hide: true } }, filesHandler);
  app.put('/files/*', { bodyLimit: MAX_UPLOAD, schema: { hide: true } }, filesHandler);
}
