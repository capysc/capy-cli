/**
 * `capy status` when the remote column is missing: why, as a code.
 *
 * A machine with no sign-in used to be labelled a network error, because the sign-in result's reason was
 * lost on the way to the report. The classifier now reads the error's code (and the sign-in's reason in
 * its details), never its sentence.
 */
import { describe, it, expect, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuthService } from '../../src/auth/authService';
import { classifyRemoteFailure, StatusCommand } from '../../src/commands/statusCommand';
import { CapyError, ERROR_CODES, type AuthResult, type SilentAuthFailureCode } from '../../src/types/index';
import { withEnv } from '../helpers/processState';

const signInFailure = (reason: SilentAuthFailureCode | undefined) =>
  new CapyError('Not authenticated. Run `capy` to sign in.', ERROR_CODES.AUTH_FAILED, { reason });

describe('classifyRemoteFailure', () => {
  it('no sign-in at all is not signed in', () => {
    expect(classifyRemoteFailure(signInFailure('no_session'))).toBe('not_signed_in');
  });

  it('a sign-in that ended is not signed in', () => {
    expect(classifyRemoteFailure(signInFailure('session_ended'))).toBe('not_signed_in');
  });

  it('an organization that is gone is not signed in', () => {
    expect(classifyRemoteFailure(signInFailure('org_not_found'))).toBe('not_signed_in');
  });

  it('an auth failure with no reason is not signed in', () => {
    expect(classifyRemoteFailure(signInFailure(undefined))).toBe('not_signed_in');
    expect(classifyRemoteFailure(new CapyError('x', ERROR_CODES.AUTH_FAILED))).toBe('not_signed_in');
  });

  it('a network failure stays a network error', () => {
    expect(classifyRemoteFailure(signInFailure('network'))).toBe('network_error');
  });

  it('a service failure stays a network error', () => {
    expect(classifyRemoteFailure(signInFailure('server_error'))).toBe('network_error');
  });

  it('PERMISSION_DENIED stays access denied', () => {
    expect(classifyRemoteFailure(new CapyError('no', ERROR_CODES.PERMISSION_DENIED))).toBe('access_denied');
  });

  it('any other coded error, and a plain Error, stay a network error', () => {
    expect(classifyRemoteFailure(new CapyError('down', ERROR_CODES.SERVICE_ERROR))).toBe('network_error');
    expect(classifyRemoteFailure(new Error('boom'))).toBe('network_error');
    expect(classifyRemoteFailure('boom')).toBe('network_error');
  });

  it('never reads the message: a plain Error that says "not authenticated" is still a network error', () => {
    expect(classifyRemoteFailure(new Error('Not authenticated. Run `capy` to sign in.'))).toBe('network_error');
  });
});

const KEEP_LOCK =
  JSON.stringify(
    {
      version: 1,
      org_id: 'org_1',
      project_id: 'proj_web',
      project_name: 'web',
      variables: { API_KEY: [{ resource_id: 'res_1', branch: 'main', value_hash: 'abc123' }] },
    },
    null,
    2,
  ) + '\n';

/** `capy status --json` in a folder with a keep.lock, when the silent sign-in answers `result`. */
async function statusJson(result: AuthResult): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), 'capy-status-signed-out-'));
  writeFileSync(join(dir, 'keep.lock'), KEEP_LOCK);
  const cwd = spyOn(process, 'cwd').mockReturnValue(dir);
  const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const silent = spyOn(AuthService.prototype, 'authenticateSilent').mockResolvedValue(result);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await withEnv({ CAPY_GLOBAL_DIR_NAME: `.capy-test-absent-${process.pid}` }, () => new StatusCommand().execute({ json: true }));
    return JSON.parse(String(log.mock.calls[0]?.[0]));
  } finally {
    log.mockRestore();
    silent.mockRestore();
    exit.mockRestore();
    cwd.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('capy status --json without a sign-in', () => {
  it('reports not_signed_in, not a network error', async () => {
    const report = await statusJson({ success: false, error: 'Not authenticated', error_code: 'no_session' });
    expect(report.remoteFailure).toBe('not_signed_in');
  });

  it('a sign-in that failed on the network is still a network error', async () => {
    const report = await statusJson({ success: false, error: 'Network unreachable', error_code: 'network' });
    expect(report.remoteFailure).toBe('network_error');
  });
});
