import { describe, expect, mock, test } from 'bun:test';
import { baselineForSnapshot, findLiveFolderDrift, snapshotFrom, verifiedSnapshotHashes } from '../../src/sync/commit';
import { ERROR_CODES, type KeepFile } from '../../src/types/index';
import { hashValue } from '../../src/sync/compareSecrets';

const BRANCH = 'development';
const KEY = 'fixture-key';

function fixture(local: Record<string, string>, remote: Record<string, string>, opts: {
  readonly branch?: string;
  readonly unreadable?: boolean;
  readonly offline?: boolean;
} = {}) {
  const pm = { readActiveBranch: () => 'staging' };
  const fm = {
    readEnvMeta: () => ({ branch: opts.branch ?? BRANCH }),
    readEncryptedEnvFile: () => local,
    parseEnvContent: () => remote,
    decryptValue: (value: string) => {
      if (opts.unreadable) throw new Error('unreadable');
      return value;
    },
  };
  const client = {
    getDecryptData: mock(async () => {
      if (opts.offline) throw new Error('unavailable');
      return { env_content: Object.keys(remote).length === 0 ? '' : 'encrypted', decrypt_key: '', expires_at: '' };
    }),
  };
  const check = () => findLiveFolderDrift(pm, fm, client, 'project', KEY);
  return { client, check };
}

describe('verify the current branch before replacing .env', () => {
  test('asks Keep for the branch in the environment header and accepts matching empty-string values', async () => {
    const f = fixture({ A: '' }, { A: '' });
    expect(await f.check()).toBeNull();
    expect(f.client.getDecryptData).toHaveBeenCalledWith('project', BRANCH, undefined, true);
  });

  test.each([
    [{ A: 'local' }, { A: 'remote' }],
    [{ A: 'local' }, {}],
    [{}, { A: 'remote' }],
  ])('reports a real live difference', async (local, remote) => {
    expect(await fixture(local, remote).check()).toEqual({ branch: BRANCH, variable: 'A' });
  });

  test('accepts a complete, empty Keep branch when the environment is also empty', async () => {
    expect(await fixture({}, {}).check()).toBeNull();
  });

  test('cannot certify unreadable or unreachable data', async () => {
    await expect(fixture({}, { A: 'unreadable' }, { unreadable: true }).check())
      .rejects.toMatchObject({ code: ERROR_CODES.DECRYPT_KEY_MISMATCH });
    await expect(fixture({}, {}, { offline: true }).check()).rejects.toThrow('unavailable');
  });
});

test('refreshing the baseline preserves the exact server entry, blob-only values and other branches', () => {
  const make = (variables: KeepFile['variables']): KeepFile => ({
    version: '3.0', project_id: 'project', org_id: 'org', project_name: 'fixture', variables,
  });
  const other = { branch: 'staging', resource_id: 'id-staging', value_hash: hashValue('other') };
  const fromKeep = { branch: BRANCH, resource_id: 'id-from-keep', value_hash: hashValue('current'), changed_at: '2026-11-20' };
  const prior = make({
    A: [other, { branch: BRANCH, resource_id: 'outdated', value_hash: hashValue('old') }],
    REMOVED: [{ branch: BRANCH, resource_id: 'old-pin', value_hash: hashValue('old') }],
  });
  const current = {
    keep: make({ A: [fromKeep] }),
    entries: {
      A: { line: 'capy:id-from-keep:fixture', plaintext: 'current', hash: hashValue('current') },
      EXTRA: { line: 'capy:id-from-blob:fixture', plaintext: 'extra', hash: hashValue('extra') },
    },
  };
  expect(baselineForSnapshot(prior, current, BRANCH).variables).toEqual({
    A: [other, fromKeep],
    EXTRA: [{ branch: BRANCH, resource_id: 'id-from-blob', value_hash: hashValue('extra') }],
  });
});

test('an omitted snapshot is distinguishable from a confirmed empty one', () => {
  const fm = { parseEnvContent: () => ({}), decryptValue: (value: string) => value };
  const absent = snapshotFrom({ env_content: '', snapshot_complete: false }, BRANCH, KEY, fm);
  const empty = snapshotFrom({ env_content: '', snapshot_complete: true }, BRANCH, KEY, fm);
  expect(verifiedSnapshotHashes(absent, BRANCH)).toBeNull();
  expect(verifiedSnapshotHashes(empty, BRANCH)).toEqual({});
});
