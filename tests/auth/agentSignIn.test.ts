import { describe, test, expect, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import path from 'path';
import { AGENT_SIGN_IN_STARTED, isMissingSignIn, startsAgentSignIn } from '../../src/auth/agentSignIn';
import { setTypedNoTerminal } from '../../src/core/requestedOrg';

const FAKE_CLI = path.join(import.meta.dir, '../fixtures/agentSignInCli.ts');

function run(args: readonly string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [FAKE_CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CAPY_TEST_NO_AGENT_SIGN_IN: '', CAPY_AGENT_SIGN_IN_CHILD: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('agent sign-in starts on its own (CAP-1039, spec 3t)', () => {
  const saved = { test: process.env.CAPY_TEST_NO_AGENT_SIGN_IN, child: process.env.CAPY_AGENT_SIGN_IN_CHILD };
  afterEach(() => {
    process.env.CAPY_TEST_NO_AGENT_SIGN_IN = saved.test;
    if (saved.child === undefined) delete process.env.CAPY_AGENT_SIGN_IN_CHILD;
    else process.env.CAPY_AGENT_SIGN_IN_CHILD = saved.child;
    setTypedNoTerminal(false);
  });

  test('only a missing sign-in counts: not an offline machine, a failing service, or another code', () => {
    expect(isMissingSignIn('AUTH_FAILED', 'no_session')).toBe(true);
    expect(isMissingSignIn('AUTH_FAILED', 'session_ended')).toBe(true);
    expect(isMissingSignIn('AUTH_FAILED', 'network')).toBe(false);
    expect(isMissingSignIn('AUTH_FAILED', 'server_error')).toBe(false);
    expect(isMissingSignIn('AUTH_FAILED', undefined)).toBe(false);
    expect(isMissingSignIn('ORG_KEYS_MISSING', 'no_session')).toBe(false);
  });

  test('a run typed --json starts it; the sign-in child itself never starts another', () => {
    process.env.CAPY_TEST_NO_AGENT_SIGN_IN = '';
    setTypedNoTerminal(true);
    expect(startsAgentSignIn('AUTH_FAILED', 'no_session')).toBe(true);
    process.env.CAPY_AGENT_SIGN_IN_CHILD = '1';
    expect(startsAgentSignIn('AUTH_FAILED', 'no_session')).toBe(false);
  });

  test('a missing sign-in in a --json run hands back the sign-in link, its QR fields and the command to run again', () => {
    const r = run(['secrets', '--json']);
    expect(r.status).toBe(3);
    const body = JSON.parse(r.stdout.trim().split('\n').pop() ?? '');
    expect(body).toMatchObject({ ok: false, code: 'PAIR_APPROVAL_PENDING', error: AGENT_SIGN_IN_STARTED, rerun: 'capy secrets --json', keys: 'not_sent' });
    // The child chooses a grant from the local account and keys.
    expect(body.child_args).toEqual(['--remote', '--json']);
    expect(body.elicitation).toMatchObject({ kind: 'link', url: 'https://keep.example/pair?c=WXYZ1234', code: 'WXYZ-1234', answer: { wait: 'capy --remote --wait --json' } });
    expect(r.stdout).not.toContain('"refused"');
  });

  test('a missing organization key requests pairing unless the caller is doing a dry run', () => {
    const env = { FAKE_CODE: 'ORG_KEYS_MISSING' };
    expect(run(['secrets', '--json'], env).status).toBe(3);
    expect(run(['secrets', '--dry-run', '--json'], env).status).toBe(1);
  });

  test('a session that ended starts it the same way', () => {
    const r = run(['deploy', '--json'], { FAKE_REASON: 'session_ended' });
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ code: 'PAIR_APPROVAL_PENDING', rerun: 'capy deploy --json' });
  });

  test('offline or a failing service keeps its own refusal: no sign-in starts', () => {
    for (const reason of ['network', 'server_error']) {
      const r = run(['secrets', '--json'], { FAKE_REASON: reason });
      expect(r.status).toBe(1);
      expect(JSON.parse(r.stdout.trim())).toEqual({ refused: true });
    }
  });

  test('a sign-in that cannot be started says so, with a code and the command to start it', () => {
    const r = run(['secrets', '--json'], { FAKE_CHILD: 'garbage' });
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false, code: 'AUTH_FAILED', reason: 'no_session', next_command: 'capy secrets --json' });
  });

  test('a start that failed keeps its own code, even when the answer is indented', () => {
    const r = run(['secrets', '--json'], { FAKE_CHILD: 'offline' });
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false, code: 'SERVICE_ERROR' });
  });

  test('without --json the link is written as plain lines, with what to run next', () => {
    const r = run(['secrets', '--non-tty']);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain(AGENT_SIGN_IN_STARTED);
    expect(r.stderr).toContain('Link: https://keep.example/pair?c=WXYZ1234');
    expect(r.stderr).toContain('Code: WXYZ-1234');
    expect(r.stderr).toContain('Then run: capy --remote --wait --json');
    expect(r.stderr).toContain('Once signed in, run again: capy secrets --non-tty');
  });
});
