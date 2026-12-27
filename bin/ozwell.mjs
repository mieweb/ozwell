#!/usr/bin/env node
import { main } from '../src/cli.mjs';

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`ozwell: ${error.message}\n`);
  process.exitCode = 1;
}
