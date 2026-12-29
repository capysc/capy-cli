/** Which row in Capy stands for a saved key. The real code runs, and only `fetch` (the service) is replaced. */
import { afterAll, afterEach, beforeAll, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { AuthService } from '../../src/auth/authService';
import { KeyEnvironment } from '../../src/flow/connector';
import { connectors } from '../../src/flow/findConnector';

const env = { CAPY_API_URL: 'https://staging-api.capy.sc', CAPY_KEEP_ORIGIN: 'https://staging-keep.capy.sc' };
const before = Object.keys(env).map(name => [name, process.env[name]] as const);
beforeAll(() => { Object.assign(process.env, env); });
afterAll(() => before.forEach(([name, value]) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; }));
afterEach(() => { mock.restore(); });

const auth = { getValidToken: async () => ({ access_token: 'token' }), getLastRefreshFailure: () => null } as unknown as AuthService;
const project = { owner: 'user-1', organization: 'org-1', project: 'web' };
const key = { service: 'examplemail', label: 'Mail sandbox', environment: KeyEnvironment.Sandbox };
const live = { ...key, label: 'Mail live', environment: KeyEnvironment.Live };
const about = { connector: 3, id: 'examplemail', service: 'examplemail', label: 'Example Mail' };
const text = (version: number) => JSON.stringify({ ...about, version, auth: 'org_key', key: { from: 'Restricted key', environments: ['live', 'sandbox'] } });
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const card = (version: number) => ({ artifact: text(version), hash: sha256(text(version)), saved: null });
const draft = (id: string, where = 'web') => ({ id, org_id: 'org-1', service_id: 'examplemail', service_name: 'Example Mail', intent_revision: 1, bindings: [{ project_id: where }] });
const row = (id: string, version: number, saved: Readonly<{ label: string; environment: string }> | null, more: object = {}) => ({ id, version, hash: sha256(text(version)), auth: 'org_key',
  ...(saved ? { saved_key: { label: saved.label, environment: saved.environment, saved_at: null } } : {}), ...more });

const service = (drafts: readonly object[], specs: readonly object[]) => {
  const sent = mock((_: Readonly<{ path: string; request: string | null }>) => {});
  spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit = {}) => {
    const { pathname } = new URL(url);
    if (init.method === 'POST') sent({ path: pathname, request: new Headers(init.headers).get('Idempotency-Key') });
    if (pathname.endsWith('/key-saved')) return Response.json({ ok: true });
    if (pathname.endsWith('/connector-definitions')) return Response.json({ specs });
    return Response.json(init.method === 'POST' ? draft('new-' + sent.mock.calls.length) : { drafts });
  }) as unknown as typeof fetch);
  return { ...connectors(auth, project), sent: () => sent.mock.calls.map(([call]) => call) };
};

test('a key gets the row that stands for it, and only a version nobody approved needs a yes', async () => {
  const mine = service([draft('a'), draft('b'), draft('c', 'other')], [row('a', 1, live), row('b', 1, key), row('c', 2, key)]);
  expect(await mine.keyConnectors([{ key, card: card(1) }], 'flow')).toEqual([{ id: 'b', version: 1, hash: sha256(text(1)), approval: null }]);
  // Skipped versions go to the same row. Another project's row is never used.
  expect(await mine.keyConnectors([{ key, card: card(4) }], 'flow')).toEqual([{ id: 'b', version: 4, hash: sha256(text(4)), approval: { id: 'b', revision: 1, key } }]);
  expect(mine.sent()).toEqual([]);
});

test('a live and a sandbox key never share a row, and the same flow asks for the same new rows', async () => {
  const none = service([], []);
  const keys = [{ key, card: card(1) }, { key: live, card: card(1) }];
  expect((await none.keyConnectors(keys, 'flow')).map(c => [c.id, c.approval?.key])).toEqual([['new-1', key], ['new-2', live]]);
  await none.keyConnectors(keys, 'flow');
  const requests = none.sent().map(({ request }) => request);
  expect(requests.slice(0, 2)).toEqual(requests.slice(2));
  expect(new Set(requests).size).toBe(2);
  // One unfinished row is there, so only one more is made.
  const one = service([draft('open')], []);
  expect((await one.keyConnectors(keys, 'flow')).map(c => c.id)).toEqual(['open', 'new-1']);
});

test('a row from before types were recorded is taken over, and one that signs in is not', async () => {
  const old = service([draft('oauth'), draft('old')], [row('oauth', 1, null, { auth: 'oauth' }), row('old', 1, null, { auth: null })]);
  expect((await old.keyConnectors([{ key, card: card(4) }], 'flow'))[0]).toMatchObject({ id: 'old', approval: { key } });
});

test('a service key is never the connector a plan signs in with, and a sign-in never takes its row', async () => {
  const signIn = JSON.stringify({ ...about, version: 3, auth: 'oauth', addresses: ['https://api.example.com'], signOut: [], headers: { A: '{access}' }, show: [],
    signIn: [{ do: 'open', url: 'https://api.example.com/ok', query: { state: '{oauth.state}' }, expect: { state: '{oauth.state}' }, hold: { code: 'code' } },
      { do: 'send', method: 'POST', url: 'https://api.example.com/token', form: { code: '{code}' }, hold: { access: 'access_token' } }] });
  const mine = service([draft('k'), draft('s')], [row('k', 3, key), row('s', 1, null, { auth: 'oauth' })]);
  const release = await mine.find({ id: 'examplemail', version: 3 }, signIn);
  expect(release).not.toHaveProperty('instance');
  // It skips version 2 and still updates its own row.
  expect((await mine.propose(release, '11111111-2222-4333-8444-555555555555')).id).toBe('s');
  await mine.confirmKey({ id: 'k', version: 3, hash: 'h', approval: null });
  expect(mine.sent()).toEqual([{ path: '/orgs/org-1/connector-definitions/k/key-saved', request: null }]);
});
