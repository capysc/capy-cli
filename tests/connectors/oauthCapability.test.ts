import { base, oauth, profiles } from './fixtures/transportProfiles';
import { expect, test } from 'bun:test';
import { apiTool, type ApiHost } from '../../src/portable/apiTool';
import { oauthProof, oauthRoute, verifySource } from '../../src/portable/oauthCapability';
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
  grant: Parameters<typeof oauthProof>[2];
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
const { spec, grant, api, map, steps, source, detail: response, list, unready, other, missing, wrongBody } = testData<Sample>('oauth.json');
const { requests, issuance } = api;
const read = spec.operations.find(op => op.verb === 'read')!;
const mint = spec.operations.find(op => op.verb === 'mint')!;
const detail = requests[read.id];
const release = fixtureRelease(spec);
const scope = {
  mode: 'add', fields: mappings('add', map), hash: release.hash, version: spec.version, id: 'instance',
  binding: { owner: 'user', organization: 'org', project: 'app', branch: 'demo' },
} as const;
const rows = steps.map(({ id, title }) => ({ id, title }));

test('a bound OAuth route supports Add and read-only Edit without inheriting replacement', () => {
  expect(oauthRoute(release.spec, grant.access, profiles)).toBe('oauth-pkce');
  expect(oauthProof(release.spec, scope, grant, api, profiles).wire).toEqual({ hash: release.hash });
  expect(validateChecklist(rows, release, release.hash, map, 'add', profiles).ok).toBeTrue();
  const edit = { ...scope, mode: 'edit', fields: scope.fields.slice(0, 1) } as const;
  expect(oauthProof(release.spec, edit, grant, { requests }, profiles).wire).toEqual({ hash: release.hash });
  expect(validateChecklist(rows.filter(r => r.id !== mint.id), release, release.hash, map.slice(0, 1), 'edit', profiles).ok).toBeTrue();
  expect(() => oauthProof(release.spec, edit, grant, api, profiles)).toThrow();
  expect(() => oauthProof(release.spec, { ...scope, mode: 'edit' }, grant, api, profiles)).toThrow();
  const { plan } = testData<Readonly<{plan: FlowPlan}>>('rotation.json');
  expect(validatePlan(plan, release, release.hash, map.slice(1), 'rotate', profiles).ok).toBeFalse();
});

test('new packages cannot change the approved login, requests, effect scope or recipient', () => {
  for (const fields of [[], [{field:'unlisted', variable:'CHECK'}], [{...scope.fields[0], variable:'PUBLIC_SETTING'}]]) {
    expect(() => oauthProof(release.spec, { ...scope, fields }, grant, {requests}, profiles)).toThrow();
  }
  for (const patch of [
    { tool: 'other' }, { version: '2.0.0' }, { challenge: { base: base + '/other' } },
    { login: [...grant.login, 'extra'] }, { login: grant.login.with(4, 'other') },
  ]) expect(() => oauthProof(release.spec, scope, { ...grant, ...patch }, api, profiles)).toThrow();
  for (const patch of [
    { url: base + '/other' }, { scopes: ['admin'] }, { operation: 'inspect' }, { field: read.fields[0] },
    { body: { ...issuance.body, extra: 'admin' } },
    { body: wrongBody }, { replaceHash: 'f'.repeat(16) },
  ]) expect(() => oauthProof(release.spec, scope, grant, { requests, issuance: { ...issuance, ...patch } }, profiles)).toThrow();
  const wrong = { ...requests, [read.id]: { ...detail, url: base + '/other' } };
  expect(() => oauthProof(release.spec, scope, grant, { ...api, requests: wrong }, profiles)).toThrow();
  for (const verb of ['discover', 'inspect', 'read', 'mint']) {
    const operations = spec.operations.map(op => op.verb === verb ? { ...op, scopes: [...op.scopes, 'extra'] } : op);
    const changed = fixtureRelease({ ...spec, operations });
    expect(validateChecklist(rows, changed, changed.hash, map, 'add', profiles).ok).toBeFalse();
    expect(() => oauthProof(changed.spec, scope, grant, api, profiles)).toThrow();
  }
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
  const discover = async (result: Row) => {
    const script = 'export default ({phase}) => phase === "request" ? ' + JSON.stringify(request) +
      ' : ' + JSON.stringify([result]);
    const scripts = Object.fromEntries(Object.keys(release.scripts).map(path => [path, script]));
    const fixture = parsePortable(JSON.stringify({ ...JSON.parse(release.artifact), scripts }), release.specText);
    const host: ApiHost = {
      account, access: grant.access, hash: fixture.hash, parameters: {},
      check: () => undefined, login: async () => true, expected: () => request, request: async () => list,
      verifyResponse: (...args) => verifySource(oauth.cli.source, ...args),
      saved: async () => null, seal: async () => { throw Error('Unexpected issuance'); },
    };
    return (await apiTool(fixture, host, scope.fields)).discover();
  };
  const selected = { id: source.id, account_id: account };
  const expected = [{ ...selected, label: source.label }];
  expect(await discover(selected)).toEqual(expected);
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
  expect(oauthProof(accepted.spec, { ...scope, hash: accepted.hash }, grant, api, profiles).wire).toEqual({ hash: accepted.hash });
  const other = declared('unapproved');
  expect(validateChecklist(rows, other, other.hash, map, 'add', profiles).ok).toBeFalse();
  expect(() => oauthProof(other.spec, { ...scope, hash: other.hash }, grant, api, profiles)).toThrow();
});
