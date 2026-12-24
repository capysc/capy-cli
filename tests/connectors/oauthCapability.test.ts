import { base, oauth, profiles } from './fixtures/transportProfiles';
import { expect, test } from 'bun:test';
import { apiTool, type ApiHost } from '../../src/portable/apiTool';
import { issueRequest, oauthProof, oauthRoute, verifyLogin, verifySource } from '../../src/portable/oauthCapability';
import { validateChecklist, validatePlan, type FlowPlan } from '../../src/portable/flowContract';
import { mappings } from '../../src/portable/mappings';
import { fixtureRelease } from './fixtures/flowPlans';

import { testData } from '../connectorTestData';
import { parsePortable, type Spec } from '../../src/portable/definition';

type Row = Readonly<Record<string, unknown>>;
type Sample = Readonly<{
  spec: Spec;
  map: readonly string[];
  steps: FlowPlan['steps'];
  api: Readonly<{
    requests: Readonly<Record<string, Row>>;
    issuance: Readonly<{ body: Row }>;
  }>;
  source: Readonly<{ id: string; label: string }>;
  detail: Row;
  unready: Row;
  other: Row;
  missing: Row;
  wrongBody: Row;
  list: Row;
}>;
const { spec, api, map, steps, source, detail: response, list, unready, other, missing, wrongBody } = testData<Sample>('oauth.json');
const { requests, issuance } = api;
const mint = spec.operations.find(op => op.verb === 'mint')!;
const access = spec.access[0].id;
const release = fixtureRelease(spec);
const scope = {
  mode: 'add', fields: mappings('add', map), hash: release.hash, version: spec.version, id: 'instance',
  binding: { owner: 'user', organization: 'org', project: 'app', branch: 'demo' },
} as const;
const rows = steps.map(({ id, title }) => ({ id, title }));

test('a bound OAuth route supports Add and read-only Edit without inheriting replacement', () => {
  expect(oauthRoute(release.spec, access, profiles)).toBe('oauth-pkce');
  expect(oauthProof(release.spec, scope, access, profiles).wire).toEqual({ hash: release.hash });
  expect(validateChecklist(rows, release, release.hash, map, 'add', profiles).ok).toBeTrue();
  const edit = { ...scope, mode: 'edit', fields: scope.fields.slice(0, 1) } as const;
  expect(oauthProof(release.spec, edit, access, profiles).wire).toEqual({ hash: release.hash });
  expect(validateChecklist(rows.filter(r => r.id !== mint.id), release, release.hash, map.slice(0, 1), 'edit', profiles).ok).toBeTrue();
  expect(oauthProof(release.spec, edit, access, profiles).issuance).toBeUndefined();
  expect(oauthProof(release.spec, scope, access, profiles)).toMatchObject({ requests, issuance });
  expect(() => oauthProof(release.spec, { ...scope, mode: 'edit' }, access, profiles)).toThrow();
  const { plan } = testData<Readonly<{plan: FlowPlan}>>('rotation.json');
  expect(validatePlan(plan, release, release.hash, map.slice(1), 'rotate', profiles).ok).toBeFalse();
});

test('new packages cannot change the approved login, requests, effect scope or recipient', () => {
  for (const fields of [[], [{field:'unlisted', variable:'CHECK'}], [{...scope.fields[0], variable:'PUBLIC_SETTING'}]]) {
    expect(() => oauthProof(release.spec, { ...scope, fields }, access, profiles)).toThrow();
  }
  const login = { tool: oauth.tool, challenge: oauth.endpoint, args: oauth.cli.login, reply: 'sealed_verification_code' };
  verifyLogin(oauth, login);
  for (const patch of [
    { tool: 'other' }, { challenge: base + '/other' }, { reply: 'plaintext' },
    { args: [...oauth.cli.login, 'extra'] }, { args: oauth.cli.login.with(4, 'other') },
  ]) expect(() => verifyLogin(oauth, { ...login, ...patch })).toThrow();
  const changedTool = { ...spec, tools: spec.tools.map(tool => ({ ...tool, exact: '99.9.9' })) };
  expect(() => oauthProof(changedTool, scope, access, profiles)).toThrow();
  expect(() => oauthProof(release.spec, { ...scope, version: spec.version + 1 }, access, profiles)).toThrow();
  expect(() => oauthProof(release.spec, scope, 'other', profiles)).toThrow();
  expect(() => oauthProof(release.spec, scope, access, [])).toThrow();
  expect(() => oauthProof(release.spec, scope, access, [...profiles, oauth])).toThrow();
  for (const verb of ['discover', 'inspect', 'read', 'mint']) {
    const operations = spec.operations.map(op => op.verb === verb ? { ...op, scopes: [...op.scopes, 'extra'] } : op);
    const changed = fixtureRelease({ ...spec, operations });
    expect(validateChecklist(rows, changed, changed.hash, map, 'add', profiles).ok).toBeFalse();
    expect(() => oauthProof(changed.spec, scope, access, profiles)).toThrow();
  }
});

test('only an authorized label slot can vary in the otherwise exact issuance request', () => {
  const policy = oauthProof(spec, scope, access, profiles).issuance!;
  const body = Object.fromEntries(Object.entries(issuance.body)
    .map(([key, value]) => [key, value === '{resource}' ? source.id : value]));
  const request = { method: 'POST', url: policy.url, body };
  expect(issueRequest(policy, source.id, request)).toEqual(request);
  expect(() => issueRequest(policy, source.id + '1', request)).toThrow();
  for (const patch of [
    { url: base + '/other' }, { method: 'GET' }, { body: wrongBody }, { scopes: ['admin'] },
    { body: { ...body, extra: 'admin' } }, { replaceHash: 'f'.repeat(16) },
    ...Object.keys(body).map(key => ({body: { ...body, [key]: 'other' }})),
  ]) expect(() => issueRequest(policy, source.id, { ...request, ...patch })).toThrow();
  const withLabel = { ...policy, body: { ...policy.body, title: '{label}' } };
  const describe = (title: unknown) => ({ ...request, body: { ...body, title } });
  expect(issueRequest(withLabel, source.id, describe('Display'))).toEqual(describe('Display'));
  for (const title of [undefined, 1, ' ', '{resource}', 'unsafe\n', 'x'.repeat(257)])
    expect(() => issueRequest(withLabel, source.id, describe(title))).toThrow();
});

test('OAuth discovery projects only the authenticated row and permits changed or missing display names', () => {
  const policy = oauth.cli.source;
  const selected = { ...source, account_id: 'account' };
  for (const label of [undefined, null, 123, {}, 'different', 'bad\nname', 'x'.repeat(2048)]) {
    const output = [{ ...selected, label, account_label: 'untrusted' }];
    expect(verifySource(policy, 'discover', list, output)).toEqual([selected]);
  }
  const absent = { ...policy, label: 'absent' };
  expect(verifySource(absent, 'discover', list, [selected])).toEqual([{ ...selected, label: '' }]);
  verifySource(absent, 'inspect', response, { ready: true }, selected);
  verifySource(absent, 'read', response, {}, selected);
  verifySource(policy, 'read', other, {}, selected);
});

test('API discovery uses the host projection and requires the signed account even without labels', async () => {
  const request = requests[spec.operations.find(op => op.verb === 'discover')!.id] as ReturnType<ApiHost['expected']>;
  const account = 'account';
  const discover = async (result: Row, proposed = request) => {
    const script = 'export default ({phase}) => phase === "request" ? ' + JSON.stringify(proposed) +
      ' : ' + JSON.stringify([result]);
    const scripts = Object.fromEntries(Object.keys(release.scripts).map(path => [path, script]));
    const fixture = parsePortable(JSON.stringify({ ...JSON.parse(release.artifact), scripts }), release.specText);
    const host: ApiHost = {
      account, access, hash: fixture.hash, parameters: {},
      check: () => undefined, login: async () => true, expected: () => request, request: async () => list,
      verifyResponse: (...args) => verifySource(oauth.cli.source, ...args),
      saved: async () => null, seal: async () => { throw Error('Unexpected issuance'); },
    };
    return (await apiTool(fixture, host, scope.fields)).discover();
  };
  const selected = { id: source.id, account_id: account };
  const expected = [{ ...selected, label: source.label }];
  expect(await discover(selected)).toEqual(expected);
  await expect(discover(selected, { ...request, url: base + '/other' })).rejects.toThrow('SCOPE_CHANGED');
  expect(await discover({ ...selected, label: 'bad\ntext', account_label: 'forged' })).toEqual(expected);
  await expect(discover({ ...selected, account_id: 'wrong' })).rejects.toThrow('SCOPE_CHANGED');
});

test('package response cannot substitute an unrelated or unverified resource', () => {
  const verify = verifySource.bind(null, oauth.cli.source);
  const selected = { ...source, account_id: 'account' };
  const different = { ...selected, id: source.id + '0' };
  verify('read', response, {}, source);
  expect(() => verify('discover', list, [different])).toThrow();
  expect(() => verify('discover', list, [selected, selected])).toThrow();
  expect(() => verify('discover', list, [source])).toThrow();
  expect(() => verify('inspect', unready, { ready: true }, source)).toThrow();
  expect(() => verify('read', response, {}, different)).toThrow();
  expect(() => verify('read', unready, {}, source)).toThrow();
  expect(() => verify('read', missing, {}, source)).toThrow();
});

test('an explicit OAuth permission must match the existing login permission exactly', () => {
  const declared = (permission: string) => fixtureRelease({
    ...spec, operations: spec.operations.map(op => op.verb === 'discover'
      ? { ...op, scopes: [...op.scopes, 'oauth:' + permission] } : op),
  });
  const accepted = declared(oauth.scope);
  expect(validateChecklist(rows, accepted, accepted.hash, map, 'add', profiles).ok).toBeTrue();
  expect(oauthProof(accepted.spec, { ...scope, hash: accepted.hash }, access, profiles).wire).toEqual({ hash: accepted.hash });
  const other = declared('unapproved');
  expect(validateChecklist(rows, other, other.hash, map, 'add', profiles).ok).toBeFalse();
  expect(() => oauthProof(other.spec, { ...scope, hash: other.hash }, access, profiles)).toThrow();
});
