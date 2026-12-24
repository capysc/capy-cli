import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { failRetrieval } from '../../src/commands/retrieveCommand';
import { CredentialStorageFailure, DiscoveryFailure } from '../../src/portable/discoveryFailure';
import { ProviderFailure } from '../../src/portable/providerFailure';
import { terminalSources } from '../../src/portable/terminalCapability';
import { terminal } from './fixtures/transportProfiles';
import { testData } from '../connectorTestData';

type Sample = Readonly<{
  source: Readonly<{ id: string; account_id: string; label: string }>;
  row: Readonly<Record<string, string>>;
}>;
const { source, row } = testData<Sample>('terminal.json');
const other = { ...source, id: 'doc-987' };
const second = { ...row, desk: other.id };
const discover = terminalSources.bind(null, terminal.cli.source);

test('identity survives absent, invalid and changed display names', () => {
  for (const title of [undefined, null, false, {}, '', '  ', 'A / B', 'lab: demo', 'Lab 🚀', 'qa_test', 'a@b.example', 'a'.repeat(201)]) {
    const response = [{ ...second, title }, { ...row, title }];
    expect(discover([other, source], response)).toEqual([{ ...other, label: '' }, { ...source, label: '' }]);
  }
  expect(discover([source], [{ ...row, title: 'Renamed' }])).toEqual([{ ...source, label: 'Renamed' }]);
});

test('missing, duplicate or mismatched identities still fail', () => {
  expect(() => discover([source], [second])).toThrow('SOURCE_IDENTITY_INVALID');
  expect(() => discover([source, other], [row, { ...second, owner: 'other' }])).toThrow('SOURCE_IDENTITY_INVALID');
  expect(() => discover([source], [row, row])).toThrow('SOURCE_IDENTITY_INVALID');
  expect(() => discover([source, source], [row])).toThrow('SOURCE_IDENTITY_INVALID');
});

test('only known host failures reach the conversation, never arbitrary message text', async () => {
  for (const [error, expected] of [
    [new DiscoveryFailure('DISCOVERY_RESPONSE_INVALID'), 'DISCOVERY_RESPONSE_INVALID'],
    [new ProviderFailure('source', 'discover'), 'SOURCE_UNAVAILABLE'],
    [new CredentialStorageFailure('CREDENTIAL_ISSUED_NOT_STORED'), 'CREDENTIAL_ISSUED_NOT_STORED'],
    [new CredentialStorageFailure('CREDENTIAL_ISSUED_STORAGE_UNCONFIRMED'), 'CREDENTIAL_ISSUED_STORAGE_UNCONFIRMED'],
    [new Error('CREDENTIAL_ISSUED_NOT_STORED'), 'RETRIEVAL_FAILED'],
    [new Error('arbitrary input'), 'RETRIEVAL_FAILED'],
  ] as const) {
    const run = { end: async (...args: Parameters<Parameters<typeof failRetrieval>[0]['end']>) => {
      expect(args).toEqual(['failed', undefined, expected]);
      return true;
    } };
    expect(await failRetrieval(run, error)).toEqual({ ok: false, code: expected });
  }
});

test('detached receipts keep confirmed issuance separate from unknown storage or provider errors', () => {
  const home = mkdtempSync(join(tmpdir(), 'discovery-'));
  try {
    for (const [status, code, expected] of [
      ['failed','DISCOVERY_TOOL_FAILED','DISCOVERY_TOOL_FAILED'],
      ['failed','CREDENTIAL_ISSUED_NOT_STORED','CREDENTIAL_ISSUED_NOT_STORED'],
      ['failed','CREDENTIAL_ISSUED_STORAGE_UNCONFIRMED','CREDENTIAL_ISSUED_STORAGE_UNCONFIRMED'],
      ['unconfirmed','CREDENTIAL_ISSUED_NOT_STORED','CREDENTIAL_ISSUED_NOT_STORED'],
      ['succeeded','CREDENTIAL_ISSUED_NOT_STORED',undefined],
      ['failed','arbitrary input',undefined],
      ['unconfirmed','SOURCE_UNAVAILABLE',undefined],
    ] as const) {
      const flow = randomUUID();
      const child = spawnSync(process.execPath, ['-e', `
        import { recordProgress } from './src/commands/continuousFlow';
        const run = process.env.CAPY_CONTINUOUS_ID;
        recordProgress({run, status:'accepted', connector:'fixture', action:'add'});
        recordProgress({run, event:'receipt', status:process.env.OUTCOME, code:process.env.CODE});
      `], { cwd: join(import.meta.dir, '../..'), encoding: 'utf8',
        env: { HOME: home, CAPY_CONTINUOUS_ID: flow, OUTCOME: status, CODE: code } });
      expect(child.status).toBe(0);
      const data = readFileSync(join(home, '.capy', 'active-plans', flow, 'public.json'), 'utf8');
      expect(JSON.parse(data).code).toBe(expected);
      expect(data).not.toContain('arbitrary input');
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
