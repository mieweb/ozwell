import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const moduleUrl = new URL('../src/neb.mjs', import.meta.url).href;
const invoke = `import { runNeb } from ${JSON.stringify(moduleUrl)}; await runNeb(process.argv.slice(1));`;

async function isolated(t) {
  const root = await mkdtemp(join(tmpdir(), 'ozwell-neb-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('cached Neb receives original arguments and owns the process exit code', async (t) => {
  const cache = await isolated(t);
  const target = `0.1.2-${process.platform}-${process.arch}-abi${process.versions.modules}`;
  const cli = join(cache, 'ozwell', 'neb', target, 'node_modules', 'ozwell', 'dist', 'neb', 'cli.js');
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 17;");
  const args = ['configure', '--sharing-file', 'file with spaces.json'];
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', invoke, '--', ...args], {
    encoding: 'utf8',
    env: { ...process.env, XDG_CACHE_HOME: cache },
  });
  assert.equal(result.status, 17, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test('rejects an unexpected runtime tarball and removes its incomplete installation', async (t) => {
  const root = await isolated(t);
  const npmCli = join(root, 'npm-cli.js');
  await writeFile(npmCli, "require('node:fs').writeFileSync('ozwell-0.1.2.tgz', 'invalid release');");
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', invoke], {
    encoding: 'utf8',
    env: { ...process.env, npm_execpath: npmCli, XDG_CACHE_HOME: root },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Neb release integrity check failed/);
  assert.deepEqual(await readdir(join(root, 'ozwell', 'neb')), []);
});
