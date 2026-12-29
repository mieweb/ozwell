import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const keyPattern = /^[A-Za-z0-9_-]{43}$/;

function serverOrigin(value) {
  const url = URL.parse(value.includes('://') ? value : 'https://' + value);
  if (!url || !/^(?:https?:\/\/)?(?:[\w.-]+|\[[a-f\d:]+\])(?::\d+)?\/?$/i.test(value)
      || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Enter the HTTPS address of your Orchestrator. HTTP is supported for an explicit loopback address.');
  }
  return url.origin;
}

// The dashboard offers a copyable curl or npx command. Read only the pairing URL from it.
function pairingLink(value) {
  const pattern = /^(https?:\/\/(?:[\w.-]+|\[[a-f\d:]+\])(?::\d+)?)\/pair\/([A-Za-z0-9_-]{43})$/i;
  const matches = value.split(/[\s'"]+/).map(word => pattern.exec(word)).filter(Boolean);
  if (matches.length === 1) return { origin: serverOrigin(matches[0][1]), key: matches[0][2] };
}

function openDashboard(origin) {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return;
  let command;
  let args = [origin + '/'];
  if (process.platform === 'darwin') command = '/usr/bin/open';
  else if (process.platform === 'win32') {
    command = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', ...args];
  } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) command = 'xdg-open';
  if (!command) return;
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); // The address is also printed for headless hosts.
  child.unref();
}

function temporaryEnrollment(origin, key) {
  // The pinned Neb runtime accepts the one-time key through a file, never argv.
  const dir = mkdtempSync(join(tmpdir(), 'ozwell-neb-pair-'));
  const enrollmentFile = join(dir, 'key');
  function cleanup() {
    process.off('exit', cleanup);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    rmSync(dir, { recursive: true, force: true });
  }
  function cancel(signal) {
    cleanup();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  }
  const interrupt = () => cancel('SIGINT');
  const terminate = () => cancel('SIGTERM');
  try {
    writeFileSync(enrollmentFile, key, { flag: 'wx', mode: 0o600 });
    process.once('exit', cleanup); // The runtime can call process.exit() on a rejected key.
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
  } catch (error) {
    cleanup();
    throw error;
  }
  return { origin, enrollmentFile, cleanup };
}

export async function requestNebPairing({ origin: knownOrigin, enrollmentFile } = {},
  { input = process.stdin, output = process.stderr, open = openDashboard } = {}) {
  let origin = knownOrigin ? serverOrigin(knownOrigin) : undefined;
  if (origin && enrollmentFile) return { origin, enrollmentFile, cleanup() {} };
  if (!input.isTTY || !output.isTTY) {
    throw new Error('Run npx ozwell neb in a terminal to pair. For unattended startup, save a policy with npx ozwell neb configure --share <selection>, then supply --orchestrator <url> and --enrollment-token-file <path> or use --local-only.');
  }
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input, output: silent, terminal: true, historySize: 0 });
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once('SIGTERM', cancel);
  terminal.once('SIGINT', cancel);
  terminal.once('close', cancel);
  async function ask(text) {
    output.write(text + ' ');
    try {
      return (await terminal.question('', { signal: abort.signal })).trim();
    } catch {
      throw new Error('Neb pairing canceled.');
    } finally {
      output.write('\n');
    }
  }
  try {
    if (!origin) {
      const address = await ask('Where is your Orchestrator running? Enter its URL or paste an Add device link (input hidden):');
      const link = pairingLink(address);
      if (link) {
        if (enrollmentFile) throw new Error('Use either a pairing link or the enrollment token file.');
        return temporaryEnrollment(link.origin, link.key);
      }
      origin = serverOrigin(address);
    }
    if (enrollmentFile) return { origin, enrollmentFile, cleanup() {} };
    output.write(`Open ${origin}/ and sign in. Choose Add device, then copy the pairing link or curl command.\n`);
    open(origin);
    const answer = await ask('Paste the pairing link, command, or one-time key (input hidden):');
    const link = pairingLink(answer);
    if (link && link.origin !== origin) throw new Error('That link belongs to a different Orchestrator. Use Add device on the server you selected.');
    const key = link?.key ?? answer;
    if (!keyPattern.test(key)) throw new Error('Enter the complete link, curl command, or one-time key shown by Add device.');
    return temporaryEnrollment(origin, key);
  } finally {
    process.off('SIGTERM', cancel);
    terminal.close();
  }
}
