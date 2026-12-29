import { describe, expect, it, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAdminEnv, resolveOperator, takeOperator, ADMIN_SERVICE_NAME } from '../src/admin-env.ts';
import { telemetryConfig } from '../src/telemetry.ts';

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'admin-env-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('admin environment', () => {
  it('loads .env when present (set variables win) and is silent without one', () => {
    const dir = tmp();
    const env: NodeJS.ProcessEnv = { KEEP: 'preset' };
    prepareAdminEnv(join(dir, '.env'), env); // missing: no error
    expect(env).toEqual({ KEEP: 'preset', OTEL_SERVICE_NAME: ADMIN_SERVICE_NAME });
    writeFileSync(join(dir, '.env'), 'KEEP=file\nPROVIDER_URI=docker:///x.sock\n');
    const env2: NodeJS.ProcessEnv = { KEEP: 'preset' };
    prepareAdminEnv(join(dir, '.env'), env2);
    expect(env2).toMatchObject({ KEEP: 'preset', PROVIDER_URI: 'docker:///x.sock' });
  });

  it('names the CLI ozwell-computer-admin unless OTEL_SERVICE_NAME is set (also in .env)', () => {
    const env: NodeJS.ProcessEnv = {};
    prepareAdminEnv(join(tmp(), '.env'), env);
    expect(telemetryConfig(env).serviceName).toBe('ozwell-computer-admin');
    const explicit: NodeJS.ProcessEnv = { OTEL_SERVICE_NAME: 'mine' };
    prepareAdminEnv(join(tmp(), '.env'), explicit);
    expect(explicit.OTEL_SERVICE_NAME).toBe('mine');
    const dir = tmp();
    writeFileSync(join(dir, '.env'), 'OTEL_SERVICE_NAME=from-file\n');
    const fromFile: NodeJS.ProcessEnv = {};
    prepareAdminEnv(join(dir, '.env'), fromFile);
    expect(fromFile.OTEL_SERVICE_NAME).toBe('from-file');
  });

  it('takes --operator from anywhere in argv', () => {
    expect(takeOperator(['list', '--operator', 'alice', '--json'])).toEqual({ argv: ['list', '--json'], operator: 'alice' });
    expect(takeOperator(['--operator=bob', 'delete', '--all'])).toEqual({ argv: ['delete', '--all'], operator: 'bob' });
    expect(takeOperator(['create', '--user', 'a', '--operator=team=ops'])).toEqual({ argv: ['create', '--user', 'a'], operator: 'team=ops' });
    expect(takeOperator(['list'])).toEqual({ argv: ['list'], operator: undefined });
  });

  it('leaves the option terminator and subsequent arguments for the command parser', () => {
    const rest = ['list', '--', '--operator', 'other'];
    expect(takeOperator(rest)).toEqual({ argv: rest, operator: undefined });
    expect(takeOperator(['--operator=alice', ...rest])).toEqual({ argv: rest, operator: 'alice' });
  });

  it('rejects missing, blank, ambiguous and duplicate operator names', () => {
    for (const args of [
      ['--operator'], ['--operator', ''], ['--operator='], ['--operator', '  '], ['--operator=  '],
      ['--operator', '--force'], ['--operator', '-h'], ['--operator', '--'],
      ['--operator', 'one', '--operator=two'], ['--operator=one', '--operator', 'one'],
    ]) expect(() => takeOperator(['update', '--all', ...args]), JSON.stringify(args)).toThrow(/--operator/);
  });

  it('resolves the operator, falling back to the OS account then the uid', () => {
    const os = () => ({ username: 'node', uid: 1000 });
    expect(resolveOperator({ USER: 'u', SUDO_USER: 's', OZWELL_ADMIN_OPERATOR: 'o' }, 'flag', os)).toBe('flag');
    expect(resolveOperator({ USER: 'u', SUDO_USER: 's', OZWELL_ADMIN_OPERATOR: 'o' }, undefined, os)).toBe('o');
    expect(resolveOperator({ USER: 'u', SUDO_USER: 's' }, undefined, os)).toBe('s');
    expect(resolveOperator({ USER: 'u' }, undefined, os)).toBe('u');
    expect(resolveOperator({}, undefined, os)).toBe('node'); // docker compose exec: no $USER
    expect(resolveOperator({}, undefined, () => ({ username: '', uid: 4242 }))).toBe('uid:4242');
    expect(resolveOperator({}, undefined, () => { throw new Error('no passwd entry'); })).toMatch(/^uid:\d+|unknown$/);
  });
});

describe('bin/admin', () => {
  const bin = fileURLToPath(new URL('../bin/admin', import.meta.url));
  const run = (args: string[], env: NodeJS.ProcessEnv) =>
    spawnSync(bin, args, { cwd: tmp(), encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

  it('runs from any directory without a .env notice, and passes --operator through', () => {
    const r = run(['--operator', 'alice'], {});
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/PROVIDER_URI is required/);
    expect(r.stderr).not.toMatch(/\.env/);
  });

  it('rejects an unsupported command before loading the provider', () => {
    const r = run(['--operator', 'alice', 'constructor'], { PROVIDER_URI: '' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown command constructor');
    expect(r.stderr).not.toContain('PROVIDER_URI');
  });

  it('shows help after a leading operator flag without a configured provider', () => {
    const r = run(['--operator', 'alice', '--help'], { PROVIDER_URI: '' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('usage:');
    expect(r.stdout).toContain('--operator <name> or --operator=<name>');
    expect(r.stderr).not.toContain('PROVIDER_URI');
  });

  it.each([
    ['missing', ['--operator']],
    ['empty', ['--operator=']],
    ['another option', ['--operator', '--json']],
    ['duplicate', ['--operator=alice', '--operator', 'bob']],
    ['after the terminator', ['--', '--operator=alice']],
  ] as const)('rejects a malformed create invocation (%s) before any audit or provisioning attempt', (_case, flags) => {
    const r = run(['create', '--user', 'u-1', ...flags], {
      OZWELL_ADMIN_OPERATOR: 'fallback', ORCHESTRATOR_DEVICE_MODE: 'false', PROVIDER_URI: 'test://local',
      ORCHESTRATOR_PROVIDER_MODULE: new URL('./fixtures/test-provider.mjs', import.meta.url).href,
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('usage:');
    expect(r.stderr).toContain('--operator <name> or --operator=<name>');
    expect(r.stderr).not.toMatch(/^\{|provisioning failed/m);
  });

  it('writes audit lines with the operator and service name', () => {
    // The provider's create fails; the admin command must still audit the attempt.
    const r = run(['create', '--user', 'u-1', '--operator', 'alice'], { ORCHESTRATOR_DEVICE_MODE: 'false', PROVIDER_URI: 'test://local', ORCHESTRATOR_PROVIDER_MODULE: new URL('./fixtures/test-provider.mjs', import.meta.url).href });
    expect(r.status).toBe(1);
    const line = JSON.parse(r.stderr.split('\n').find((l) => l.startsWith('{'))!);
    expect(line).toMatchObject({ name: 'ozwell-computer-admin', component: 'admin', operator: 'alice', action: 'create', outcome: 'failed' });
  });
});
