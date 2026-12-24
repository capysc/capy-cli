import { protectedPair } from '../../src/config/connectorDeployment';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, mock, test } from 'bun:test';
import { createIntent, registry, verifyFolders } from '../../src/connectors/draftRegistry';
import { parseDraft } from '../../src/connectors/connectorBundle';
import { testData } from '../connectorTestData';
const [{ service }] = testData<readonly Readonly<{ service: string }>[]>('examples.json');
const input = testData<Readonly<Record<string, unknown>>>('examples/' + service + '/draft.json');

const draft = parseDraft(input);
const key = '11111111-2222-4333-8444-555555555555';
const scope = { org: draft.org_id, owner: 'member' };
const folders = draft.bindings.map((p) => ({ ...p, ...scope, branch: 'release' }));
const projects = folders.map((p) => p.project_id);
const intent = createIntent(service, undefined, projects);
const testRegistry = (answer: unknown, status = 200) => {
  const call = mock(async (_url: string, _opts: RequestInit) => Response.json(answer, { status }));
  return { client: registry(protectedPair('https://staging-api.capy.sc','https://staging-keep.capy.sc')!, scope, 'synthetic', call as unknown as typeof fetch), call };
};

test('draft client posts only the selected projects and preserves the retry key', async () => {
  const { client, call } = testRegistry({ ...draft, token: 'not-returned', session: 'also-hidden' });
  for (const attempt of [1, 2]) {
    expect(await client.create(intent, key)).toEqual(draft);
    const [url, opts] = call.mock.calls[attempt - 1];
    expect(url).toBe('https://staging-api.capy.sc/orgs/org-fixture/connector-drafts');
    expect(opts.redirect).toBe('error');
    expect(opts.method).toBe('POST');
    expect(new Headers(opts.headers).get('Idempotency-Key')).toBe(key);
    expect(JSON.parse(String(opts.body))).toEqual({ service_id: service, bindings: draft.bindings });
  }
  await expect(testRegistry({ drafts: [draft, draft] }).client.list()).rejects.toThrow('DRAFT_UNVERIFIED');
  await expect(client.create(intent, 'bad-id')).rejects.toThrow('DRAFT_INVALID');
  expect(call).toHaveBeenCalledTimes(2);
  expect(await client.get(draft.id)).toEqual(draft);
  expect(await testRegistry({ drafts: [input] }).client.list()).toEqual([draft]);
});

test('Other uses a name as data only and requires a full match on create', async () => {
  const own = { ...draft, service_id: null, service_name: 'Demo service' };
  const other = createIntent('other', own.service_name, projects);
  expect(await testRegistry(own).client.create(other, key)).toEqual(own);
  await expect(testRegistry({ ...own, service_name: 'Another' }).client.create(other, key)).rejects.toThrow(
    'DRAFT_UNVERIFIED',
  );
  await expect(
    testRegistry({ ...own, bindings: draft.bindings.slice(0, 1) }).client.create(other, key),
  ).rejects.toThrow('DRAFT_UNVERIFIED');
});

test('no partial scope, branch-qualified binding, redirect or alternate organization', async () => {
  for (const invalid of [[], [projects[0], projects[0]], ['web@release'], ['web/invalid']])
    expect(() => createIntent(service, undefined, invalid)).toThrow('DRAFT_INVALID');
  expect(verifyFolders(scope, folders, draft.bindings)).toEqual([]);
  expect(verifyFolders(scope, folders.slice(1), draft.bindings)).toEqual([draft.bindings[0]]);
  for (const patch of [
    { org: 'different' },
    { owner: 'different' },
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

test('installed registry verbs refuse a mismatched API or Keep origin before authentication', () => {
  const pair = { CAPY_API_URL:'https://staging-api.capy.sc', CAPY_KEEP_ORIGIN:'https://staging-keep.capy.sc' };
  for (const args of [
    ['list'],
    ['setup', 'example'],
    ['create', 'demo', '--binding', 'demo', '--request-id', key],
  ]) {
    for (const override of [
      { CAPY_API_URL: 'http://127.0.0.1:1' },
      { CAPY_KEEP_ORIGIN: 'https://example.invalid' },
      { CAPY_KEEP_ORIGIN: pair.CAPY_KEEP_ORIGIN + '/' },
      { CAPY_KEEP_ORIGIN: '' },
      { CAPY_API_URL: 'https://api.capy.sc', CAPY_KEEP_ORIGIN: 'https://keep.capy.sc' },
    ]) {
      const result = spawnSync(
        'node',
        [join(__dirname, '../../dist/index-dev.js'), 'connector', ...args, '--json'],
        {
          env: { PATH: process.env.PATH, CAPY_BIN_NAME: 'capy', ...pair, ...override },
          encoding: 'utf8',
          timeout: 10000,
        },
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).code).toBe('DEPLOYMENT_REQUIRED');
    }
  }
}, 30000);
