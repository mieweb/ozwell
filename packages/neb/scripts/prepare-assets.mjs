import { chmod, cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';

await chmod(new URL('../dist/neb/cli.js', import.meta.url), 0o755);
await cp(new URL('../src/web/static/', import.meta.url), new URL('../dist/web/static/', import.meta.url), { recursive: true });

// Include license text for the runtime packages used by the standalone builds.
// Other npm dependencies keep their own notice files in the bundled node_modules.
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
const notices = ['Third-party notices for Neb', '', 'The browser preview is distributed under the Neb project license.'];
for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }).sort()) {
  let metadata;
  try {
    metadata = findPackageJSON(name, import.meta.url);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  // npm may omit native optional dependencies when the platform cannot build them.
  if (!metadata && Object.hasOwn(manifest.optionalDependencies ?? {}, name)) continue;
  if (!metadata) throw Error('Install Neb dependencies before generating notices: ' + name);
  const { version } = JSON.parse(await readFile(metadata));
  const dir = dirname(metadata);
  let files = (await readdir(dir)).filter(file => /^(licen[sc]e|notice|copying)([.-].*)?$/i.test(file)).sort().map(file => join(dir, file));
  // The SDK npm tarball omits its MIT text. This copy comes from the vendor's
  // checksum-pinned release of the same version used by the macOS installer.
  if (!files.length && name === '@trycua/cua-driver') files = [new URL('./licenses/cua-driver-' + version + '.txt', import.meta.url)];
  if (!files.length) throw Error('Missing license for ' + name + '@' + version);
  notices.push('', name + '@' + version);
  for (const file of files) notices.push('', (await readFile(file, 'utf8')).trimEnd());
}
await writeFile(new URL('../docs/third-party-notices.txt', import.meta.url), notices.join('\n') + '\n');
