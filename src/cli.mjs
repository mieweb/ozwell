import { readFile } from 'node:fs/promises';

const help = `Ozwell CLI

Usage:
  ozwell agent create --server <url> --file <agent.yaml> [--name <alias>]
  ozwell agent run <alias> [--port <port>]
  ozwell devices list --server <origin> [--user <id>]
  ozwell devices login --server <origin> [--user <id>]
  ozwell neb [flags]
  ozwell neb configure
  ozwell --version

Run ozwell or ozwell neb to reconnect this device or pair it with an Orchestrator.
Use ozwell neb --local-only to start the local service without an Orchestrator.
Use ozwell neb --help for desktop, shell, and file sharing options.
`;

export async function main(argv) {
  const [command, ...args] = argv;
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(help);
    return;
  }
  if (command === '--version' || command === '-v') {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(manifest.version);
    return;
  }
  if (command === 'devices') {
    const { devices } = await import('./devices.mjs');
    return devices(args);
  }
  if (command === 'agent') {
    const [action, ...options] = args;
    if (!action || action === '--help' || action === '-h' || action === 'help') {
      process.stdout.write(help);
      return;
    }
    if (action === 'create') {
      const { createAgent } = await import('./agent-create.mjs');
      await createAgent(options);
      return;
    }
    if (action === 'run') {
      const { runAgent } = await import('./agent-run.mjs');
      await runAgent(options);
      return;
    }
    throw new Error(`Unknown agent command "${action}". See ozwell agent --help.`);
  }
  if (!command || command === 'neb' || command === 'configure' || command.startsWith('-')) {
    const { runNeb } = await import('./neb.mjs');
    await runNeb(command === 'neb' ? args : argv);
    return;
  }
  throw new Error(`Unknown command "${command}". See ozwell --help.`);
}
