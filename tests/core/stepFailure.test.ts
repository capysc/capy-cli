import { describe, expect, test } from 'bun:test';
import { STEP_FAILURE_COPY, stepCode, stepFailure } from '../../src/core/stepFailure';
import { ERROR_CODES } from '../../src/types/index';

describe('step failures (CAP-980)', () => {
  test('silent sign-in codes become CLI error codes an agent can branch on', () => {
    expect(stepCode('session_ended')).toBe(ERROR_CODES.AUTH_FAILED);
    expect(stepCode('no_session')).toBe(ERROR_CODES.AUTH_FAILED);
    expect(stepCode('network')).toBe(ERROR_CODES.NETWORK_ERROR);
    expect(stepCode('server_error')).toBe(ERROR_CODES.SERVICE_ERROR);
    expect(stepCode('SECRETS_STALE_BASE')).toBe('SECRETS_STALE_BASE');
  });

  test('every failure has a code, a sentence with its next step, and a command a fresh agent can run', () => {
    const signedOut = stepFailure('session_ended', STEP_FAILURE_COPY.deployConfigNotSent, 'capy', 'capy');
    expect(signedOut).toEqual({ ok: false, code: 'AUTH_FAILED', message: `${STEP_FAILURE_COPY.deployConfigNotSent} Sign in with \`capy pair --json\`, then run \`capy\`.`, next_command: 'capy pair --json && capy' });
    const retry = stepFailure('NETWORK_ERROR', STEP_FAILURE_COPY.servicesNotRecorded, 'capy', 'capy summary --json');
    expect(retry.next_command).toBe('capy summary --json');
    expect(retry.message).toContain('Run `capy summary --json` to try again.');
  });

  test('a failure message never carries a value', () => {
    const f = stepFailure('SERVICE_ERROR', 'rejected API_TOKEN=abc123def456', 'capy', 'capy');
    expect(f.message).not.toContain('abc123def456');
  });
});
