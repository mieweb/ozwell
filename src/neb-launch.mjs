import { createPrivateKey, createPublicKey } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function orchestratorOrigin(value) {
  const url = typeof value === 'string' && URL.parse(value);
  if (url && url.href === url.origin + '/' && (url.protocol === 'https:'
      || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    return url.origin;
  }
  throw new Error('Expected an HTTPS Orchestrator origin, or HTTP on loopback.');
}

function showDestination(origin, paired) {
  process.stderr.write(`${paired ? 'Reconnecting' : 'Connecting'} Neb to ${origin}\n` +
    'The local URL printed by Neb opens diagnostics for this device. The Orchestrator connection is outbound.\n');
}

// These are existing Neb identities. Never include JSON.parse or URL errors in
// diagnostics: their messages can contain a fragment of the device credential.
async function savedEnrollment(path) {
  let file;
  try {
    if (process.platform === 'win32' && !(await lstat(path)).isFile()) {
      throw new Error('The Neb device identity must be a regular file.');
    }
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error(`Cannot open the saved Neb device identity at ${path}. Check the file and its permissions.`);
  }

  let state;
  try {
    const info = await file.stat();
    if (!info.isFile() || (process.platform !== 'win32'
        && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
      throw new Error(`The Neb device identity at ${path} must be a private, user-owned file (0600 on Unix).`);
    }
    const source = await file.readFile('utf8');
    try { state = JSON.parse(source); } catch { /* Report a credential-free error below. */ }
  } finally {
    await file.close();
  }
  const invalid = () => new Error(`Invalid saved Neb device identity at ${path}. Check the enrollment before restarting.`);
  if (typeof state?.origin !== 'string' || typeof state.public_key !== 'string' || typeof state.private_key !== 'string') throw invalid();
  // An incomplete enrollment must have a usable keypair before asking the
  // owner for a fresh key. Never report the parsed key or an OpenSSL error.
  let origin;
  try {
    const key = createPrivateKey(state.private_key);
    if (key.asymmetricKeyType !== 'ed25519' || createPublicKey(key).export({ type: 'spki', format: 'pem' }) !== state.public_key) throw invalid();
    origin = orchestratorOrigin(state.origin);
  } catch { throw invalid(); }
  if (origin !== state.origin) throw invalid();
  // An interrupted first enrollment has a generated keypair but no device ID.
  if (!Object.hasOwn(state, 'device_id') && !Object.hasOwn(state, 'connect_url')) return { origin, paired: false };
  if (typeof state.device_id !== 'string' || !state.device_id.trim()) throw invalid();
  if (Object.hasOwn(state, 'connect_url')) {
    const socketBase = origin.replace(/^http/, 'ws');
    const socket = typeof state.connect_url === 'string' && state.connect_url && URL.parse(state.connect_url, socketBase);
    if (!socket || socket.username || socket.password || socket.host !== new URL(origin).host
        || !['ws:', 'wss:'].includes(socket.protocol) || (origin.startsWith('https:') && socket.protocol !== 'wss:')) throw invalid();
  }
  return { origin, paired: true };
}

export async function prepareNebLaunch(argv, cliUrl) {
  if (argv[0] === 'configure') return { argv };
  const localOnly = argv.includes('--local-only');
  if (localOnly) {
    argv = argv.filter(arg => arg !== '--local-only');
    delete process.env.NEB_ORCHESTRATOR_URL;
  }
  // Let the pinned runtime apply its own flags, environment precedence and
  // platform defaults. The same resolved config will be used at startup.
  const { loadConfig } = await import(new URL('../config.js', cliUrl));
  let parsed;
  try { parsed = loadConfig(process.env, argv, 'neb'); }
  catch {
    // The legacy runtime echoes unrecognized positionals, including pairing secrets.
    if (argv.some(value => /https?:\/\/.*\/pair\//i.test(value))) {
      throw new Error('Run npx ozwell neb and paste the Add device link at the hidden pairing prompt.');
    }
    return { argv }; // Other usage errors retain the runtime's diagnostics and exit code.
  }
  const { config, args } = parsed;
  if (args.help || args.version || args.rearm || args.emp || args.printMcpTools) return { argv, showHelp: args.help };
  if (localOnly) {
    if (config.orchestratorUrl || args.pairing) throw new Error('Choose either --local-only or an Orchestrator connection.');
    return { argv };
  }
  const path = config.connectorStateFile ?? join(dirname(config.tokenFile), 'device.json');
  const saved = await savedEnrollment(path);
  const explicit = config.orchestratorUrl && orchestratorOrigin(config.orchestratorUrl);
  if (saved && explicit && saved.origin !== explicit) {
    throw new Error('The saved Neb device belongs to a different Orchestrator. Use a separate --connector-state-file to enroll elsewhere.');
  }
  const origin = explicit ?? saved?.origin;
  if (saved?.paired || args.pairing || (explicit && config.enrollmentTokenFile)) {
    showDestination(origin, saved?.paired);
    return { argv: explicit ? argv : [...argv, '--orchestrator', origin] };
  }
  const { requestNebPairing } = await import('./neb-onboarding.mjs');
  const pairing = await requestNebPairing({ origin, enrollmentFile: config.enrollmentTokenFile });
  showDestination(pairing.origin, false);
  return { argv: [...argv, '--orchestrator', pairing.origin, '--enrollment-token-file', pairing.enrollmentFile], cleanup: pairing.cleanup };
}
