/**
 * `capy --remote` (CAP-1039, spec 3t) is a flag of bare `capy` only. Anywhere else it is refused before any handler
 * runs, and the flags that answer a sign-in are refused without it, so nothing runs that the agent did not mean.
 */
import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const ROOT = path.join(import.meta.dir, '../..');

function cli(entry: 'src/index.ts' | 'src/index-dev.ts', args: readonly string[]) {
  const home = mkdtempSync(path.join(tmpdir(), 'capy-remote-flag-'));
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, entry), ...args], {
      cwd: home,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, CAPY_HOME: path.join(home, '.capy') },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const json = (stdout: string) => JSON.parse(stdout.slice(stdout.indexOf('{')));

describe('capy --remote is bare-only', () => {
  test('in front of a subcommand it is refused, coded, and nothing runs', () => {
    const r = cli('src/index.ts', ['secrets', '--remote', '--json']);
    expect(r.status).toBe(1);
    expect(json(r.stdout)).toMatchObject({ ok: false, code: 'REMOTE_FLAG_BARE_ONLY', error: '--remote works only on its own: capy --remote. Nothing was run.' });
  });

  test('a sign-in cannot be previewed', () => {
    const r = cli('src/index.ts', ['--remote', '--dry-run', '--json']);
    expect(r.status).toBe(1);
    expect(json(r.stdout).error).toContain("--dry-run isn't available for capy --remote");
  });

  test('the answer flags without --remote are refused, naming the command they belong to', () => {
    const r = cli('src/index.ts', ['--wait', '--code', 'AB12', '--json']);
    expect(r.status).toBe(1);
    expect(json(r.stdout)).toMatchObject({ code: 'REMOTE_FLAG_BARE_ONLY', error: '--wait, --code works only with --remote: capy --remote --wait. Nothing was run.' });
  });

  test('the dev build names its own binary', () => {
    const r = cli('src/index-dev.ts', ['status', '--remote', '--json']);
    expect(r.status).toBe(1);
    expect(json(r.stdout).error).toBe('--remote works only on its own: capy-dev --remote. Nothing was run.');
  });

  test('capy login is gone: sign-in is capy --remote', () => {
    const r = cli('src/index.ts', ['login', '--json']);
    expect(r.stdout + r.stderr).not.toContain('PAIR_APPROVAL_PENDING');
    expect(r.status).not.toBe(0);
  });
});
