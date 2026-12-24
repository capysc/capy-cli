import { oauth } from './fixtures/transportProfiles';
import { testData } from '../connectorTestData';
import { recovery } from './fixtures/recovery';
import { expect, mock, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderFailure, providerResponse } from '../../src/portable/providerFailure';
import { withAccessRecovery } from '../../src/portable/recoverAccess';
import { recoveryCopy } from '../../src/portable/recoveryCopy';

test('explicit provider refusals, narrow scopes, stale sessions and transient reads have distinct safe prompts', async () => {
  const { errors } = testData<Readonly<{
    errors: readonly Readonly<{ status: number; body: Record<string, unknown>; reason: string }>[];
  }>>('recovery.json');
  expect(errors.length).toBeGreaterThanOrEqual(6);
  for (const {status,body,reason} of errors) {
    const response = Response.json({ ...body, message: 'private-response', secret: 'never-log' }, { status });
    const failure = await providerResponse(response,'discover',oauth.cli.errors).catch(error => error);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure).toMatchObject({ stage: 'discover', status, reason });
    const copy = recoveryCopy(recovery.spec.label, failure.reason, failure.stage, failure.status);
    expect(copy.detail).toContain(String(status));
    expect(JSON.stringify([copy, failure])).not.toMatch(/private-response|never-log/);
    if (reason === 'permission') expect(copy.detail).toMatch(/role/);
    if (status === 403 && reason === 'scope') {
      const noPolicy = await providerResponse(Response.json(body, {status}), 'discover').catch(error => error);
      expect(noPolicy).toMatchObject({ reason:'permission' });
    }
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
    await expect(withAccessRecovery({ flow: flow as never, label: recovery.spec.label, check, accessStep: async () => undefined,
      deadline: Date.now() + (mode === 'expired' ? -1000 : 10000) }, { selection: { revision: 0, configuration: null } }, attempt)).rejects.toThrow();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  }
});

test('Add and Edit separate provider consent from fresh approval of each variable write', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'capy-retry-'));
  try {
    writeFileSync(join(home,'marker'),'isolated');
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir,'fixtures/recoverTransfer.ts')], {
      env: { ...process.env, CAPY_API_URL:'https://staging-api.capy.sc', CAPY_KEEP_ORIGIN:'https://staging-keep.capy.sc',
        HOME: home, TEST_HOME: home, CAPY_GLOBAL_DIR_NAME: '.capy' }, stdout: 'pipe', stderr: 'pipe',
    });
    if (result.exitCode) throw Error(result.stderr.toString());
  } finally { rmSync(home, { recursive: true, force: true }); }
});
