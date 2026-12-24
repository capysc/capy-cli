import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { failRetrieval } from '../../src/commands/retrieveCommand';
import { DiscoveryFailure } from '../../src/portable/discoveryFailure';
import { ProviderFailure } from '../../src/portable/providerFailure';
import { terminalSources } from '../../src/portable/terminalCapability';
import { terminal } from './fixtures/transportProfiles';
import { testData } from '../connectorTestData';

type Sample = Readonly<{
  source: Readonly<{ id: string; account_id: string; label: string }>;
  row: Readonly<Record<string, string>>;
}>;
const { source, row } = testData<Sample>('terminal.json');
const saved = { resource_id: source.id, account_id: source.account_id };
const other = { ...source, id: 'doc-987' };
const second = { ...row, desk: other.id };
const discover = terminalSources.bind(null, terminal.cli.source);

test('a saved choice requires safe presentation only for the authenticated selection', () => {
  for (const title of ['Preview / 2', 'Other: demo', 'Lab 🚀', 'qa_test', 'a@b.example', 'a'.repeat(32)]) {
    const response = [{ ...second, title }, row];
    expect(discover([other, source], response, saved)).toEqual([{ ...source, label: row.title }]);
    expect(() => discover([other, source], response)).toThrow('SOURCE_DISPLAY_UNSAFE');
    expect(() => discover([source], [{ ...row, title }], saved)).toThrow('SOURCE_DISPLAY_UNSAFE');
  }
});

test('scope never substitutes a missing source or suppresses an identity mismatch', () => {
  expect(discover([other], [second], saved)).toEqual([]);
  expect(discover([source], [row], { ...saved, account_id: 'other' })).toEqual([]);
  expect(() => discover([source, other], [row, { ...second, owner: 'other' }], saved)).toThrow('SOURCE_IDENTITY_INVALID');
  expect(() => discover([source], [row, row], saved)).toThrow('SOURCE_IDENTITY_INVALID');
  expect(() => discover([source, source], [row], saved)).toThrow('SOURCE_IDENTITY_INVALID');
});

test('only known host failures reach the conversation, never arbitrary message text', async () => {
  for (const [error, expected] of [
    [new DiscoveryFailure('DISCOVERY_RESPONSE_INVALID'), 'DISCOVERY_RESPONSE_INVALID'],
    [new ProviderFailure('source', 'discover'), 'SOURCE_UNAVAILABLE'],
    [new Error('SOURCE_DISPLAY_UNSAFE'), 'RETRIEVAL_FAILED'],
    [new Error('arbitrary input'), 'RETRIEVAL_FAILED'],
  ] as const) {
    const run = { end: async (...args: Parameters<Parameters<typeof failRetrieval>[0]['end']>) => {
      expect(args).toEqual(['failed', undefined, expected]);
      return true;
    } };
    expect(await failRetrieval(run, error)).toEqual({ ok: false, code: expected });
  }
});

test('detached local receipts retain only enumerated discovery failures', () => {
  const home = mkdtempSync(join(tmpdir(), 'discovery-'));
  try {
    for (const [status, code, expected] of [
      ['failed','DISCOVERY_TOOL_FAILED','DISCOVERY_TOOL_FAILED'],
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
