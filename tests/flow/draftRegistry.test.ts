import { protectedPair } from '../../src/config/connectorDeployment';
import { expect, mock, test } from 'bun:test';
import { createIntent, parseDraft, registry } from '../../src/flow/draftRegistry';

const service = 'examplemail';
const input = { id: 'draft-1', org_id: 'org-fixture', service_id: service, service_name: 'Example Mail', intent_revision: 1,
  bindings: [{ project_id: 'web' }, { project_id: 'worker' }], extra: 'dropped' };

const draft = parseDraft(input);
const key = '11111111-2222-4333-8444-555555555555';
const scope = { org: draft.org_id, owner: 'member' };
const projects = draft.bindings.map((p) => p.project_id);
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

test('a draft from the service is checked field by field', () => {
  for (const bad of [null, {}, { ...input, id: '../x' }, { ...input, service_name: ' ' }, { ...input, intent_revision: 0 }, { ...input, bindings: [] },
    { ...input, bindings: [{ project_id: 'a/b' }] }, { ...input, bindings: [{ project_id: 'web' }, { project_id: 'web' }] }])
    expect(() => parseDraft(bad)).toThrow();
  expect(() => registry(protectedPair('https://staging-api.capy.sc', 'https://staging-keep.capy.sc')!, { org: '', owner: 'member' }, 'synthetic')).toThrow('NOT_SIGNED_IN');
});
