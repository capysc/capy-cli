import { base, oauth, profiles } from './fixtures/transportProfiles';
import { expect, test } from 'bun:test';
import { oauthProof, oauthRoute, verifySource } from '../../src/portable/oauthCapability';
import { validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { mappings } from '../../src/portable/mappings';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import { printShop as mail } from './fixtures/transportExamples';

const scopeFor = (verb: string) => {
  if (verb === 'mint') return ['zone:permit'];
  if (verb === 'read') return ['zone:get', 'runner:email-domain:contact'];
  if (verb === 'discover') return ['zone:list', 'runner:oauth-pkce'];
  return ['zone:status'];
};
const spec = {
  ...mail, service: 'outbox', id: 'outbox',
  operations: mail.operations.map(op => ({ ...op, scopes: scopeFor(op.verb) })),
};
const release = fixtureRelease(spec);
const grant = {
  access: 'oauth', tool: 'oauth-pkce', version: '1.0.0', challenge: { base: base + '/consent' },
  login: [base + '/clients', base + '/exchange', base + '/end', base + '/keys', 'dispatch', 'org.code', 'org_id'],
};
const detail = { method: 'GET', url: base + '/names/{resource}' };
const requests = { discover: { method: 'GET', url: base + '/names' },
  inspect: { method: 'GET', url: base + '/check/{resource}' }, read: detail };
const issuance = {
  field: 'permit', operation: 'authorize', scopes: scopeFor('mint'), url: base + '/permit',
  body: { title: 'Outbox', action: 'send', zone: '{resource}' },
};
const api = { requests, issuance };
const map = ['contact=MAIL_FROM', 'permit=APP_KEY'];
const scope = {
  mode: 'add', fields: mappings('add', map), hash: release.hash, version: spec.version, id: 'instance',
  binding: { owner: 'user', organization: 'org', project: 'app', branch: 'demo' },
} as const;
const rows = examples[1].plan.steps.map(({ id, title }) => ({ id, title }));

test('new service requests approved PKCE for Add and a contact-only Edit without inheriting replacement', () => {
  expect(oauthRoute(release.spec, 'oauth', profiles)).toBe('oauth-pkce');
  expect(oauthProof(release.spec, scope, grant, api, profiles).wire).toEqual({ hash: release.hash });
  expect(validateChecklist(rows, release, release.hash, map, 'add', profiles).ok).toBeTrue();
  const edit = { ...scope, mode: 'edit', fields: scope.fields.slice(0, 1) } as const;
  expect(oauthProof(release.spec, edit, grant, { requests }, profiles).wire).toEqual({ hash: release.hash });
  expect(validateChecklist(rows.filter(r => r.id !== 'authorize'), release, release.hash, map.slice(0, 1), 'edit', profiles).ok).toBeTrue();
  expect(() => oauthProof(release.spec, edit, grant, api, profiles)).toThrow();
  expect(() => oauthProof(release.spec, { ...scope, mode: 'edit' }, grant, api, profiles)).toThrow();
  const disguised = fixtureRelease({ ...spec, service: mail.service });
  const rotate = { ...examples[1].plan, action: 'rotate', connector: 'outbox@4', bind: { permit: 'APP_KEY' },
    steps: examples[1].plan.steps.filter(r => r.id !== 'contact') };
  expect(validatePlan(rotate, disguised, disguised.hash, map.slice(1), 'rotate', profiles).ok).toBeFalse();
});

test('new packages cannot change the approved login, requests, effect scope or recipient', () => {
  for (const patch of [
    { tool: 'other' }, { version: '2.0.0' }, { challenge: { base: base + '/other' } },
    { login: [...grant.login, 'extra'] }, { login: grant.login.with(4, 'other') },
  ]) expect(() => oauthProof(release.spec, scope, { ...grant, ...patch }, api, profiles)).toThrow();
  for (const patch of [
    { url: base + '/other' }, { scopes: ['admin'] }, { operation: 'inspect' }, { field: 'contact' },
    { body: { ...issuance.body, action: 'admin' } },
    { body: { ...issuance.body, zone: 'other' } }, { replaceHash: 'f'.repeat(16) },
  ]) expect(() => oauthProof(release.spec, scope, grant, { requests, issuance: { ...issuance, ...patch } }, profiles)).toThrow();
  const wrong = { ...requests, read: { ...detail, url: base + '/other' } };
  expect(() => oauthProof(release.spec, scope, grant, { ...api, requests: wrong }, profiles)).toThrow();
  for (const verb of ['discover', 'inspect', 'read', 'mint']) {
    const operations = spec.operations.map(op => op.verb === verb ? { ...op, scopes: [...op.scopes, 'extra'] } : op);
    const changed = fixtureRelease({ ...spec, operations });
    expect(validateChecklist(rows, changed, changed.hash, map, 'add', profiles).ok).toBeFalse();
    expect(() => oauthProof(changed.spec, scope, grant, api, profiles)).toThrow();
  }
});

test('package response cannot substitute an unrelated or unverified domain', () => {
  const source = { id: 'zone-123', label: 'example.test' };
  const domain = { zone: source.id, host: source.label, features: { send: true }, kind: 'entry', verified: true };
  const list = { complete: true, items: [domain] };
  const verify = verifySource.bind(null, oauth.cli.source);
  verify('discover', list, [source]);
  verify('read', domain, {}, source);
  expect(() => verify('discover', list, [{ ...source, label: 'other.test' }])).toThrow();
  expect(() => verify('inspect', { ...domain, verified: false }, { ready: true }, source)).toThrow();
  expect(() => verify('read', { ...domain, host: 'other.test' }, {}, source)).toThrow();
  expect(() => verify('read', { ...domain, features: {} }, {}, source)).toThrow();
});

test('an explicit OAuth permission must match the existing login permission exactly', () => {
  const declared = (permission: string) => fixtureRelease({
    ...spec, operations: spec.operations.map(op => op.verb === 'discover'
      ? { ...op, scopes: [...op.scopes, 'oauth:' + permission] } : op),
  });
  const accepted = declared('dispatch');
  expect(validateChecklist(rows, accepted, accepted.hash, map, 'add', profiles).ok).toBeTrue();
  expect(oauthProof(accepted.spec, { ...scope, hash: accepted.hash }, grant, api, profiles).wire).toEqual({ hash: accepted.hash });
  const other = declared('unapproved');
  expect(validateChecklist(rows, other, other.hash, map, 'add', profiles).ok).toBeFalse();
  expect(() => oauthProof(other.spec, { ...scope, hash: other.hash }, grant, api, profiles)).toThrow();
});

test('a team contact needs no domain rule while a required domain constraint cannot be removed', () => {
  const ordinary = {
    ...spec,
    operations: spec.operations.map(op => op.verb === 'read' ? { ...op, scopes: oauth.read } : op),
  };
  expect(oauthRoute(fixtureRelease(ordinary).spec, 'oauth', profiles)).toBe('unsupported');
  const team = {
    ...ordinary,
    resources: [{ id: 'team', label: 'Team' }],
    operations: ordinary.operations.map(op => ({ ...op, resource: 'team' })),
  };
  const { emailDomain, ...policy } = oauth;
  expect(emailDomain).toBeTrue();
  expect(oauthRoute(fixtureRelease(team).spec, 'oauth', [{ ...policy, resource: 'team' }])).toBe('oauth-pkce');
});
