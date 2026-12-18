import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, mock, test } from 'bun:test';
import { createIntent, registry, verifyFolders } from '../../src/connectors/draftRegistry';
import { parseDraft } from '../../src/connectors/connectorBundle';
import input from './examples/sampledb/draft.json';

const draft = parseDraft(input);
const key = '11111111-2222-4333-8444-555555555555';
const scope = { org: draft.org_id, owner: 'member' };
const folders = draft.bindings.map((p) => ({ ...p, ...scope }));
const pairs = folders.map((p) => p.project_id + '@' + p.branch);
const intent = createIntent('sampledb', undefined, pairs);
const testRegistry = (answer: unknown, status = 200) => {
  const call = mock(async (_url: string, _opts: RequestInit) => Response.json(answer, { status }));
  return { client: registry(scope, 'synthetic', call as unknown as typeof fetch), call };
};

test('draft client posts only the reviewed pairs and preserves the retry key', async () => {
  const { client, call } = testRegistry({ ...draft, token: 'not-returned', session: 'also-hidden' });
  for (const attempt of [1, 2]) {
    expect(await client.create(intent, key)).toEqual(draft);
    const [url, opts] = call.mock.calls[attempt - 1];
    expect(url).toBe('https://staging-api.capy.sc/orgs/org-fixture/connector-drafts');
    expect(opts.redirect).toBe('error');
    expect(opts.method).toBe('POST');
    expect(new Headers(opts.headers).get('Idempotency-Key')).toBe(key);
    expect(JSON.parse(String(opts.body))).toEqual({ service_id: 'sampledb', bindings: draft.bindings });
  }
  await expect(testRegistry({ drafts: [draft, draft] }).client.list()).rejects.toThrow('DRAFT_UNVERIFIED');
  await expect(client.create(intent, 'bad-id')).rejects.toThrow('DRAFT_INVALID');
  expect(call).toHaveBeenCalledTimes(2);
  expect(await client.get(draft.id)).toEqual(draft);
  expect(await testRegistry({ drafts: [draft] }).client.list()).toEqual([draft]);
});

test('Other uses a name as data only and requires a full match on create', async () => {
  const own = { ...draft, service_id: null, service_name: 'Demo service' };
  const other = createIntent('other', own.service_name, pairs);
  expect(await testRegistry(own).client.create(other, key)).toEqual(own);
  await expect(testRegistry({ ...own, service_name: 'Another' }).client.create(other, key)).rejects.toThrow(
    'DRAFT_UNVERIFIED',
  );
  await expect(
    testRegistry({ ...own, bindings: draft.bindings.slice(0, 1) }).client.create(other, key),
  ).rejects.toThrow('DRAFT_UNVERIFIED');
});

test('no partial scope, implicit branch, redirect or alternate organization', async () => {
  for (const invalid of [[], ['web'], [pairs[0], pairs[0]], ['web@../dev'], ['web@']])
    expect(() => createIntent('sampledb', undefined, invalid)).toThrow('DRAFT_INVALID');
  expect(verifyFolders(scope, folders, draft.bindings)).toEqual([]);
  expect(verifyFolders(scope, folders.slice(1), draft.bindings)).toEqual([draft.bindings[0]]);
  for (const patch of [
    { org: 'different' },
    { owner: 'different' },
    { branch: 'main' },
    { project_id: 'other' },
  ])
    expect(() => verifyFolders(scope, [{ ...folders[0], ...patch }], draft.bindings)).toThrow(
      'DRAFT_MISMATCH',
    );
  for (const patch of [{ org_id: 'another' }, { id: 'another' }])
    await expect(testRegistry({ ...draft, ...patch }).client.get(draft.id)).rejects.toThrow('DRAFT_MISMATCH');
  for (const [status, code] of [
    [401, 'NOT_SIGNED_IN'],
    [403, 'DRAFT_FORBIDDEN'],
    [409, 'DRAFT_STALE'],
    [404, 'DRAFT_UNAVAILABLE'],
    [302, 'DRAFT_UNAVAILABLE'],
  ] as const) {
    const { client, call } = testRegistry({ sensitive: 'not forwarded' }, status);
    await expect(client.create(intent, key)).rejects.toThrow(code);
    expect(call).toHaveBeenCalledTimes(1);
  }
});

test('installed registry verbs refuse a non-staging API or Keep origin before authentication', () => {
  for (const args of [
    ['list'],
    ['setup', 'example'],
    ['create', 'demo', '--binding', 'demo@preview', '--request-id', key],
  ]) {
    for (const override of [
      { CAPY_API_URL: 'http://127.0.0.1:1' },
      { CAPY_KEEP_ORIGIN: 'https://example.invalid' },
    ]) {
      const result = spawnSync(
        'node',
        [join(__dirname, '../../bin/capy-staging'), 'connector', ...args, '--json'],
        {
          env: { PATH: process.env.PATH, ...override },
          encoding: 'utf8',
          timeout: 10000,
        },
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).code).toBe('STAGING_REQUIRED');
    }
  }
}, 30000);
