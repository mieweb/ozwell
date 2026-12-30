import { randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { loadAgent } from './agent-create.mjs';

const HELP = 'Usage: ozwell agent run <name> [--port <0-65535>]\nStarts a foreground worker on 127.0.0.1. The default port is assigned by the OS.';
const PROMPT_LIMIT = 64 * 1024;
const COMPLETION_LIMIT = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBounded(stream, limit, error) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw error;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

async function readPrompt(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Send the prompt as application/json.');
  }
  const tooLarge = new HttpError(413, 'Prompt request exceeds 64 KiB.');
  if (Number(req.headers['content-length']) > PROMPT_LIMIT) throw tooLarge;
  const text = await readBounded(req.iterator({ destroyOnReturn: false }), PROMPT_LIMIT, tooLarge);
  let input;
  try { input = JSON.parse(text); } catch { throw new HttpError(400, 'Invalid JSON.'); }
  if (typeof input?.prompt !== 'string' || !input.prompt.trim()) {
    throw new HttpError(400, 'Supply a nonempty prompt string.');
  }
  return input.prompt;
}

async function complete(agent, prompt, signal) {
  const response = await fetch(`${agent.server}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${agent.agentKey}`, 'content-type': 'application/json',
      'Agent-Id': agent.workerId, 'Agent-Name': agent.name.slice(0, 64),
    },
    body: JSON.stringify({ messages: [{ role: 'user', content: prompt }], stream: false }),
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(502, `Ozwell API returned HTTP ${response.status}.`);
  }
  const text = await readBounded(response.body, COMPLETION_LIMIT, new HttpError(502, 'Completion exceeds 2 MiB.'));
  const completion = JSON.parse(text);
  if (!completion?.choices?.[0]?.message) throw new HttpError(502, 'Ozwell API returned an invalid completion.');
  return completion;
}

function worker(agent, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const stopping = new AbortController();
  let active = 0;
  const server = createServer({ headersTimeout: 15_000, requestTimeout: 30_000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(204).end(); return; }
    if (req.method !== 'POST' || req.url !== '/run') { sendJson(res, 404, { error: 'Unknown route.' }); return; }
    const received = Buffer.from(req.headers.authorization ?? '');
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      sendJson(res, 401, { error: 'A worker bearer token is required.' });
      return;
    }
    if (active >= 8) { sendJson(res, 429, { error: 'Worker busy. Try again shortly.' }); return; }
    active++;
    const client = new AbortController();
    res.once('close', () => client.abort());
    const deadline = AbortSignal.timeout(120_000);
    const signal = AbortSignal.any([client.signal, stopping.signal, deadline]);
    try {
      const prompt = await readPrompt(req);
      const completion = await complete(agent, prompt, signal);
      sendJson(res, 200, completion);
    } catch (error) {
      if (!res.destroyed) {
        if (deadline.aborted) sendJson(res, 504, { error: 'Ozwell API timed out.' });
        else if (error instanceof HttpError) sendJson(res, error.status, { error: error.message });
        else sendJson(res, 502, { error: 'Unable to complete the request with the configured Ozwell API.' });
      }
    } finally {
      req.resume();
      active--;
    }
  });
  server.maxConnections = 64;
  return {
    server,
    stop() {
      stopping.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function runAgent(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' }, port: { type: 'string', default: '0' } },
  });
  if (values.help) { console.log(HELP); return; }
  if (positionals.length !== 1) throw new Error(HELP);
  if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) throw new Error('Port must be an integer from 0 to 65535.');
  const agent = await loadAgent(positionals[0]);
  // Several workers can run the same registered definition.
  agent.workerId = process.env.OZWELL_AGENT_ID ?? randomUUID();
  if (!/^[!-~]{1,256}$/.test(agent.workerId)) throw new Error('OZWELL_AGENT_ID must be 1–256 printable ASCII characters without spaces.');
  const token = process.env.OZWELL_RUNNER_TOKEN ?? agent.runnerToken;
  if (typeof token !== 'string' || !/^[!-~]{16,1024}$/.test(token)) {
    throw new Error('Set OZWELL_RUNNER_TOKEN to a local token of 16 to 1024 printable characters without spaces.');
  }
  const { server, stop } = worker(agent, token);
  server.listen(Number(values.port), '127.0.0.1');
  await once(server, 'listening');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    console.log(`Agent ${agent.name} is listening at http://127.0.0.1:${server.address().port}`);
    await once(server, 'close');
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}
