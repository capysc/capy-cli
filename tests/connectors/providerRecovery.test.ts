import { expect, mock, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderFailure, providerResponse } from '../../src/portable/providerFailure';
import { withAccessRecovery } from '../../src/portable/recoverAccess';
import { recoveryCopy } from '../../src/portable/recoveryCopy';

test('explicit provider refusals, narrow scopes, stale sessions and transient reads have distinct safe prompts', async () => {
  for (const [status, code, reason] of [[403, 'permission_denied', 'permission'], [403, 'restricted_api_key', 'scope'],
    [401, 'unknown', 'expired'], [400, 'invalid_scope', 'scope'], [429, 'limit', 'limited'], [503, 'unknown', 'unavailable']] as const) {
    const response = Response.json({ name: code, message: 'private-response', secret: 'never-log' }, { status });
    const failure = await providerResponse(response,'discover').catch(error => error);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure).toMatchObject({ stage: 'discover', status, reason });
    const copy = recoveryCopy('Resend', failure.reason, failure.stage, failure.status);
    expect(copy.detail).toContain(String(status));
    expect(JSON.stringify([copy, failure])).not.toMatch(/private-response|never-log/);
    if (reason === 'permission') expect(copy.detail).toMatch(/role/);
  }
});

test('never retries scope/identity failures, pending answers, expired deadlines or changed bindings', async () => {
  for (const mode of ['scope', 'pending', 'expired', 'changed', 'identity']) {
    const send = mock(async () => undefined);
    const flow = { state: { pending: mode === 'pending' }, send };
    const attempt = mock(async () => {
      if (mode === 'scope' || mode === 'identity') throw Error(mode);
      throw new ProviderFailure('permission','inspect',403);
    });
    const check = async () => { if (mode === 'changed') throw Error('changed'); };
    await expect(withAccessRecovery({ flow: flow as never, label: 'Resend', check, accessStep: async () => undefined,
      deadline: Date.now() + (mode === 'expired' ? -1000 : 10000) }, { selection: { revision: 0, configuration: null } }, attempt)).rejects.toThrow();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  }
});

test('Add recovers provider access and Edit requires fresh approval only for the overwrite', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'capy-retry-'));
  try {
    writeFileSync(join(home,'marker'),'isolated');
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir,'fixtures/recoverTransfer.ts')], {
      env: { ...process.env, HOME: home, TEST_HOME: home, CAPY_GLOBAL_DIR_NAME: '.capy' }, stdout: 'pipe', stderr: 'pipe',
    });
    if (result.exitCode) throw Error(result.stderr.toString());
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('guided key errors stay on the selected source and never replay an approved action', () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/guidedCorrection.ts')]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test('guided entry without inspect forwards the answer unchanged after review with no provider call', () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/guidedCorrection.ts'), '--entry-only']);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
