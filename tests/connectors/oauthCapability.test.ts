import { base, oauth, profiles } from './fixtures/transportProfiles';
import { expect, test } from 'bun:test';
import { oauthProof, oauthRoute, verifySource } from '../../src/portable/oauthCapability';
import { validateChecklist, validatePlan, type FlowPlan } from '../../src/portable/flowContract';
import { mappings } from '../../src/portable/mappings';
import { fixtureRelease } from './fixtures/flowPlans';

import { testData } from '../connectorTestData';
import type { Spec } from '../../src/portable/definition';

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

test('package response cannot substitute an unrelated or unverified resource', () => {
  const verify = verifySource.bind(null, oauth.cli.source);
  verify('discover', list, [source]);
  verify('read', response, {}, source);
  expect(() => verify('discover', list, [{ ...source, label: 'other' }])).toThrow();
  expect(() => verify('inspect', unready, { ready: true }, source)).toThrow();
  expect(() => verify('read', other, {}, source)).toThrow();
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
