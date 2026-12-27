import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

it('starts the private metrics listener without a VM provider and keeps discovery disabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orchestrator-metrics-'));
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  // Let the OS allocate both ports. The two loggers may flush in either order.
  // Use a fresh environment so a developer's provider or telemetry config cannot leak in.
  const child = spawn(process.execPath, [cli], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      LOG_LEVEL: 'info', ORCHESTRATOR_DEVICE_MODE: 'true', ORCHESTRATOR_TOKEN: 'management',
      ORCHESTRATOR_HOST: '127.0.0.1', ORCHESTRATOR_PORT: '0', ORCHESTRATOR_DATA_DIR: dir,
      ORCHESTRATOR_NEB_INSTALLER_DIR: dir, ORCHESTRATOR_NEB_PACKAGE_PATH: join(dir, 'neb.tgz'),
      ORCHESTRATOR_INTERNAL_HOST: '127.0.0.1', ORCHESTRATOR_INTERNAL_PORT: '0', ORCHESTRATOR_INTERNAL_TOKEN: 'scraper',
    },
  });
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const listeners = await vi.waitFor(() => {
      const addresses = [...stdout.matchAll(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/g)].map(match => match[1]);
      expect(addresses, stderr || stdout).toHaveLength(2);
      return addresses;
    }, { timeout: 8_000 });
    async function get(origin: string, path: string, token?: string) {
      const response = await fetch(origin + path, {
        headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(2000),
      });
      return { origin, status: response.status, body: await response.text() };
    }
    const scrapes = await Promise.all(listeners.map(origin => get(origin, '/metrics', 'scraper')));
    expect(scrapes.map(r => r.status).sort()).toEqual([200, 401]);
    const internal = scrapes.find(r => r.status === 200)!;
    expect(internal.body).toContain('ozwell_orchestrator_nodejs_version_info');
    expect((await get(internal.origin, '/health')).status).toBe(204);
    expect((await get(internal.origin, '/metrics')).status).toBe(401);
    expect((await get(internal.origin, '/metrics', 'management')).status).toBe(401);
    for (const path of ['/sd', '/instances/example/metrics']) expect((await get(internal.origin, path, 'scraper')).status).toBe(404);
  } finally {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    try { await closed; }
    finally {
      clearTimeout(force);
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}, 20_000);
