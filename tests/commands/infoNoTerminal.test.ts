/**
 * `capy info` in a folder with a keep.lock when the silent sign-in fails.
 *
 * With a terminal it may fall back to the browser sign-in. Without one (container, CI, agent) nobody can
 * finish that sign-in, so it must not start one: it refuses at once, coded, with the command to run instead.
 */
import { describe, it, expect, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuthService } from '../../src/auth/authService';
import { authenticateForInfo, InfoCommand, notSignedInRefusal } from '../../src/commands/infoCommand';
import type { AuthResult } from '../../src/types/index';
import { withTty } from '../helpers/processState';

const KEEP_LOCK =
  JSON.stringify({ version: 1, org_id: 'org_1', project_id: 'proj_web', project_name: 'web', variables: {} }, null, 2) + '\n';

const FAILED: AuthResult = { success: false, error: 'Not authenticated', error_code: 'no_session' };
const SIGNED_IN: AuthResult = { success: true, user_id: 'user_1', user_email: 'a@example.com', organization_id: 'org_1', organizations: [] };

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

class ExitSignal extends Error {
  constructor(public readonly code: number | undefined) {
    super('exit');
  }
}

/** Runs `capy info` in a folder with a keep.lock, signed out, and reports what it called and printed. */
async function infoSignedOut(opts: { readonly json: boolean; readonly terminal: boolean; readonly devMode?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'capy-info-no-terminal-'));
  writeFileSync(join(dir, 'keep.lock'), KEEP_LOCK);
  const cwd = spyOn(process, 'cwd').mockReturnValue(dir);
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitSignal(code);
  }) as never);
  const silent = spyOn(AuthService.prototype, 'authenticateSilent').mockResolvedValue(FAILED);
  const browser = spyOn(AuthService.prototype, 'authenticate').mockResolvedValue(FAILED);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  const run = () => new InfoCommand(undefined, opts.devMode === true).execute({ json: opts.json });
  try {
    const thrown: unknown = await (opts.terminal ? withTty({ stdin: true }, run) : run()).then(() => null, (e: unknown) => e);
    if (thrown !== null && !(thrown instanceof ExitSignal)) throw thrown;
    return {
      exitCode: thrown instanceof ExitSignal ? thrown.code : undefined,
      browserSignIns: browser.mock.calls.length,
      stdout: strip(log.mock.calls.map((a) => a.map(String).join(' ')).join('\n')),
      stderr: strip(err.mock.calls.map((a) => a.map(String).join(' ')).join('\n')),
    };
  } finally {
    err.mockRestore();
    log.mockRestore();
    browser.mockRestore();
    silent.mockRestore();
    exit.mockRestore();
    cwd.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('capy info, signed out, in a folder with a keep.lock', () => {
  it('without a terminal and with --json: no browser sign-in, exit 1, the coded refusal on stdout', async () => {
    const r = await infoSignedOut({ json: true, terminal: false });
    expect(r.browserSignIns).toBe(0);
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, code: 'AUTH_FAILED', reason: 'no_session', next_command: 'capy --remote --json' });
    expect(r.stderr).toBe('');
  });

  it('the dev build names its own binary', async () => {
    const r = await infoSignedOut({ json: true, terminal: false, devMode: true });
    expect(JSON.parse(r.stdout).next_command).toBe('capy-dev --remote --json');
  });

  it('without a terminal and without --json: no browser sign-in, exit 1, the existing line on stderr', async () => {
    const r = await infoSignedOut({ json: false, terminal: false });
    expect(r.browserSignIns).toBe(0);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toBe('Not signed in. Run capy to authenticate.');
    expect(r.stdout).toBe('');
  });

  it('with a terminal: the browser sign-in is still offered, and --json still answers in JSON (onboarding v2)', async () => {
    const r = await infoSignedOut({ json: true, terminal: true });
    expect(r.browserSignIns).toBe(1);
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
  });
});

describe('authenticateForInfo', () => {
  const fake = (silent: AuthResult, browser: AuthResult) => {
    const authenticate = spyOn({ authenticate: async (_: string) => browser }, 'authenticate');
    return { authenticate, service: { authenticate, authenticateSilent: async () => silent } };
  };

  it('a silent sign-in that works is used, with or without a terminal', async () => {
    const { authenticate, service } = fake(SIGNED_IN, FAILED);
    expect(await authenticateForInfo(service, 'org_1', true, false)).toBe(SIGNED_IN);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('keep.lock and a terminal: falls back to the browser sign-in', async () => {
    const { authenticate, service } = fake(FAILED, SIGNED_IN);
    expect(await authenticateForInfo(service, 'org_1', true, true)).toBe(SIGNED_IN);
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('keep.lock and no terminal: the silent failure, no browser sign-in', async () => {
    const { authenticate, service } = fake(FAILED, SIGNED_IN);
    expect(await authenticateForInfo(service, 'org_1', true, false)).toBe(FAILED);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('no keep.lock: never a browser sign-in, terminal or not', async () => {
    const { authenticate, service } = fake(FAILED, SIGNED_IN);
    expect(await authenticateForInfo(service, undefined, false, true)).toBe(FAILED);
    expect(authenticate).not.toHaveBeenCalled();
  });
});

describe('notSignedInRefusal', () => {
  it('carries the silent failure code as the reason, and no_session when there is none', () => {
    expect(notSignedInRefusal({ success: false, error_code: 'network' }, 'capy').reason).toBe('network');
    expect(notSignedInRefusal({ success: false }, 'capy').reason).toBe('no_session');
  });
});
