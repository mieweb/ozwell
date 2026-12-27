import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';

export const createHelp = `Usage: ozwell agent create --server <url> --file <agent.yaml> [--name <name>]

Register the YAML definition with an Ozwell API server. The filename stem is
the default local name. Set OZWELL_API_KEY or enter the parent key when prompted.
The agent's credentials are stored in your per-user Ozwell configuration.
`;

function configRoot() {
  if (process.env.OZWELL_CONFIG_DIR) return resolve(process.env.OZWELL_CONFIG_DIR);
  const userConfig = process.env.XDG_CONFIG_HOME
    || (process.platform === 'win32' && process.env.APPDATA)
    || join(homedir(), '.config');
  return join(userConfig, 'ozwell');
}

function agentDirectory(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(name)
      || name.endsWith('.') || /^(con|nul|prn|aux|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) {
    throw new Error('Use a local agent name of 1–96 letters, numbers, dots, underscores or hyphens, starting with a letter or number. Use --name to specify it.');
  }
  return join(configRoot(), 'agents', name);
}

function serverBase(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Supply a valid Ozwell API base URL with --server.'); }
  const loopback = ['localhost', '[::1]'].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
      || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS server URL without credentials, query, or fragment. HTTP is supported on loopback.');
  }
  return url.href.replace(/\/+$/, '');
}

function safeCredential(value) {
  return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);
}

async function parentKey() {
  if (safeCredential(process.env.OZWELL_API_KEY)) return process.env.OZWELL_API_KEY;
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('Set OZWELL_API_KEY to the parent API key for this server.');
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  const abort = new AbortController();
  prompt.once('SIGINT', () => abort.abort());
  prompt.once('close', () => abort.abort());
  try {
    process.stderr.write('Ozwell parent API key (input hidden): ');
    let key;
    try { key = await prompt.question('', { signal: abort.signal }); }
    catch { throw new Error('Agent registration canceled.'); }
    if (!safeCredential(key)) throw new Error('Enter a valid parent API key.');
    return key;
  } finally {
    prompt.close();
    process.stderr.write('\n');
  }
}

async function privateDirectory(path) {
  await mkdir(path, { mode: 0o700, recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || (process.platform !== 'win32'
      && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) {
    throw new Error('Use a user-owned Ozwell configuration directory that other users cannot modify.');
  }
}

function pendingMessage(name, dir) {
  return `Check the registration on the server before retrying. The reserved local name "${name}" is at ${dir}.`;
}

export async function createAgent(args) {
  const { values } = parseArgs({
    args, options: { server: { type: 'string' }, file: { type: 'string' },
      name: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { process.stdout.write(createHelp); return; }
  if (!values.server || !values.file) throw new Error('Agent creation requires --server <url> and --file <agent.yaml>.');
  const server = serverBase(values.server);
  const name = values.name ?? basename(values.file, extname(values.file));
  const dir = agentDirectory(name);
  const yaml = await readFile(values.file, 'utf8');
  if (!yaml.trim()) throw new Error('The agent definition is empty.');
  const key = await parentKey();
  await privateDirectory(configRoot());
  await privateDirectory(join(configRoot(), 'agents'));
  // Reserve the alias before registering. A concurrent invocation must never issue a second POST.
  try { await mkdir(dir, { mode: 0o700 }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`The local name "${name}" is already registered or reserved. Inspect ${dir} before retrying.`);
  }

  let response;
  try {
    response = await fetch(`${server}/v1/agents`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Type': 'application/yaml', Accept: 'application/json', Authorization: `Bearer ${key}` },
      body: yaml,
    });
  } catch {
    throw new Error(`Could not confirm agent registration. ${pendingMessage(name, dir)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    // A redirect or explicit client rejection did not create a registration. A server error is ambiguous.
    if (response.status >= 300 && response.status < 500 && response.status !== 408) {
      await rmdir(dir);
      throw new Error(`The Ozwell API rejected agent registration (HTTP ${response.status}).`);
    }
    throw new Error(`The Ozwell API returned HTTP ${response.status}. ${pendingMessage(name, dir)}`);
  }

  let data;
  try { data = await response.json(); } catch { /* The server may already have registered the agent. */ }
  if (!safeCredential(data?.agent_key) || typeof data?.agent_id !== 'string' || !/^[\w.-]+$/.test(data.agent_id)) {
    throw new Error(`The server returned an incomplete agent registration. ${pendingMessage(name, dir)}`);
  }
  const profile = {
    name, server, agentId: data.agent_id, agentKey: data.agent_key,
    runnerToken: randomBytes(32).toString('base64url'),
  };
  try {
    const temp = join(dir, 'registration.tmp');
    await writeFile(temp, JSON.stringify(profile, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    await rename(temp, join(dir, 'registration.json'));
  } catch {
    throw new Error(`The server created agent ${data.agent_id}, but saving the credentials failed. ${pendingMessage(name, dir)}`);
  }
  process.stdout.write(`Registered "${name}" as ${data.agent_id} on ${server}.\n`);
  return { name, server, agentId: data.agent_id };
}

export async function loadAgent(name) {
  const file = join(agentDirectory(name), 'registration.json');
  let profile;
  try {
    const info = await lstat(file);
    if (!info.isFile() || (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('Use a user-owned registration file with owner-only permissions.');
    }
    const raw = await readFile(file, 'utf8');
    try { profile = JSON.parse(raw); } catch { throw new Error('Malformed agent registration file.'); }
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`No completed registration for "${name}" in ${file}.`);
    throw error;
  }
  if (profile?.name !== name || !safeCredential(profile.agentKey) || !safeCredential(profile.runnerToken)
      || typeof profile.agentId !== 'string' || !/^[\w.-]+$/.test(profile.agentId)) {
    throw new Error('Malformed agent registration file.');
  }
  return { name, server: serverBase(profile.server), agentId: profile.agentId, agentKey: profile.agentKey, runnerToken: profile.runnerToken };
}
