import { prepareNebLaunch } from './neb-launch.mjs';
import { fileURLToPath } from 'node:url';

export async function runNeb(args) {
  const cliUrl = new URL(import.meta.resolve('@mieweb/neb/cli'));
  const cli = fileURLToPath(cliUrl);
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
