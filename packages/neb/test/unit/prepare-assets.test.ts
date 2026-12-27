import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';

const run = promisify(execFile);
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'neb-notices-'));
  for (const path of ['scripts', 'dist/neb', 'src/web/static', 'docs', 'node_modules/required-fixture']) {
    await mkdir(join(dir, path), { recursive: true });
  }
  await copyFile(new URL('../../scripts/prepare-assets.mjs', import.meta.url), join(dir, 'scripts/prepare-assets.mjs'));
  await writeFile(join(dir, 'dist/neb/cli.js'), '');
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    dependencies: { 'required-fixture': '1.0.0' }, optionalDependencies: { 'node-pty': '1.1.0' },
  }));
  await writeFile(join(dir, 'node_modules/required-fixture/package.json'), JSON.stringify({ name: 'required-fixture', version: '1.0.0' }));
  await writeFile(join(dir, 'node_modules/required-fixture/LICENSE'), 'required license');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const prepare = () => run(process.execPath, ['scripts/prepare-assets.mjs'], { cwd: dir });
const notices = () => readFile(join(dir, 'docs/third-party-notices.txt'), 'utf8');

it('skips an absent optional PTY but requires a license when it is installed', async () => {
  await prepare();
  expect(await notices()).toContain('required license');
  expect(await notices()).not.toContain('node-pty');
  const pty = join(dir, 'node_modules/node-pty');
  await mkdir(pty);
  await writeFile(join(pty, 'package.json'), JSON.stringify({ name: 'node-pty', version: '1.1.0' }));
  await expect(prepare()).rejects.toThrow('Missing license for node-pty@1.1.0');
  await writeFile(join(pty, 'LICENSE'), 'optional license');
  await prepare();
  expect(await notices()).toContain('optional license');
});

it('still fails if a required dependency is missing', async () => {
  await rm(join(dir, 'node_modules/required-fixture'), { recursive: true });
  await expect(prepare()).rejects.toThrow('required-fixture');
});
