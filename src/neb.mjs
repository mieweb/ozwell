import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareNebLaunch } from './neb-launch.mjs';

// Pin Neb independently of the public CLI, which owns the ozwell package name.
const version = '0.1.2';
const tarball = `ozwell-${version}.tgz`;
const url = `https://registry.npmjs.org/ozwell/-/${tarball}`;
const integrity = 'sha512-krPuvPqLwPzU9XLDYiGgWcTvwc2zQRKR2PgFMeMU184V+PPWnRXtAnyA+v9WMh8goI0qswi6GdUzHTOEQqFYVA==';
const entry = join('node_modules', 'ozwell', 'dist', 'neb', 'cli.js');

function npm(args, cwd) {
  // Use Node directly for npm's JS entry point, including on Windows where a
  // .cmd shim cannot be spawned without a shell.
  const fromEnv = process.env.npm_execpath;
  let cli = fromEnv && basename(fromEnv) === 'npm-cli.js' ? fromEnv : undefined;
  if (!cli && process.platform === 'win32') {
    cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!existsSync(cli)) throw new Error('Neb setup requires npm alongside Node.js.');
  }
  const child = spawn(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {
    cwd,
    stdio: ['ignore', process.stderr, process.stderr],
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`npm ${args[0]} failed during Neb setup (${signal ?? code}).`));
    });
  });
}

async function runtimePath() {
  const userCache = process.env.XDG_CACHE_HOME
    || (process.platform === 'win32' && process.env.LOCALAPPDATA)
    || join(homedir(), '.cache');
  const cache = join(userCache, 'ozwell', 'neb');
  const target = join(cache, `${version}-${process.platform}-${process.arch}-abi${process.versions.modules}`);
  const cli = join(target, entry);
  try {
    await access(cli);
    return cli;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, '.install-'));
  try {
    process.stderr.write(`Installing Neb ${version} for this user…\n`);
    await writeFile(join(stage, 'package.json'), '{"name":"ozwell-neb-cache","private":true}');
    await npm(['pack', '--silent', '--prefer-offline', '--ignore-scripts', url], stage);
    const digest = createHash('sha512').update(await readFile(join(stage, tarball))).digest('base64');
    if (`sha512-${digest}` !== integrity) throw new Error('Neb release integrity check failed.');
    await npm(['install', '--global=false', '--prefix=.', '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--prefer-offline', `./${tarball}`], stage);
    await access(join(stage, entry));
    await rm(join(stage, tarball));
    try {
      await rename(stage, target);
    } catch (error) {
      // Another first-time launch may have finished installing the same release.
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) || !existsSync(cli)) throw error;
    }
    return cli;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function runNeb(args) {
  const cli = await runtimePath();
  const cliUrl = pathToFileURL(cli);
  const launch = await prepareNebLaunch(args, cliUrl);
  // Neb owns the original terminal, working directory, exit status and signals.
  process.argv.splice(1, process.argv.length - 1, cli, ...launch.argv);
  try {
    await import(cliUrl.href);
    if (launch.showHelp) process.stdout.write('\nA paired Neb reconnects to its saved Orchestrator. Use --local-only to run locally.\n');
  } finally {
    await launch.cleanup?.();
  }
}
