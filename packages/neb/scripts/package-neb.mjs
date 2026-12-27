import { execFileSync } from 'node:child_process';
import { mkdir, rename } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const output = resolve('artifacts/standalone');
await mkdir(output, { recursive: true });
const packed = execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--workspaces=false', '--ignore-scripts', '--json', '--pack-destination', output], { encoding: 'utf8' });
await rename(join(output, JSON.parse(packed)[0].filename), join(output, 'neb-cli.tgz'));
