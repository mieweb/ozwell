#!/usr/bin/env node
import { runNeb } from '../src/neb.mjs';

try {
  await runNeb(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`neb: ${error.message}\n`);
  process.exitCode = 1;
}
