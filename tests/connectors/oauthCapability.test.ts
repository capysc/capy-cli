import { expect, test } from 'bun:test';
import { oauthProof, oauthRoute, verifyDomainResponse } from '../../src/portable/oauthCapability';
import { validateChecklist, validatePlan } from '../../src/portable/flowContract';
import { mappings } from '../../src/portable/mappings';
import { examples, fixtureRelease } from './fixtures/flowPlans';
import mail from './fixtures/plan-resend-spec.json';

const scopeFor = (verb: string) => {
  if (verb === 'mint') return ['api-keys:create:sending_access'];
  if (verb === 'read') return ['domains:read', 'runner:email-domain:sender'];
  if (verb === 'discover') return ['domains:read', 'runner:oauth-pkce'];
  return ['domains:read'];
};
const spec = {
  ...mail, service: 'outbox', id: 'outbox', hosts: ['api.resend.com'],
  operations: mail.operations.map(op => ({ ...op, scopes: scopeFor(op.verb) })),
};
const release = fixtureRelease(spec);
const base = 'https://api.resend.com';
const grant = {
  access: 'oauth', tool: 'oauth-pkce', version: '1.0.0', challenge: { base: base + '/oauth/authorize' },
  login: [base + '/oauth/register', base + '/oauth/token', base + '/oauth/revoke', base + '/.well-known/jwks.json',
    'full_access', 'team_id', 'teamId', 'team.id'],
};
const detail = { method: 'GET', url: base + '/domains/{resource}' };
const requests = { discover: { method: 'GET', url: base + '/domains?limit=100' }, inspect: detail, read: detail };
const issuance = {
  field: 'sending', operation: 'issue', scopes: scopeFor('mint'), url: base + '/api-keys',
  body: { name: 'Outbox', permission: 'sending_access', domain_id: '{resource}' },
};
const api = { requests, issuance };
const map = ['sender=MAIL_FROM', 'sending=APP_KEY'];
const scope = {
  mode: 'add', fields: mappings('add', map), hash: release.hash, version: spec.version, id: 'instance',
  binding: { owner: 'user', organization: 'org', project: 'app', branch: 'demo' },
} as const;
const rows = examples[1].plan.steps.map(({ id, title }) => ({ id, title }));

test('new service requests approved PKCE for Add and a sender-only Edit without inheriting replacement', () => {
  expect(oauthRoute(release.spec, 'oauth')).toBe('oauth-pkce');
  expect(oauthProof(release.spec, scope, grant, api)).toEqual({ hash: release.hash });
  expect(validateChecklist(rows, release, release.hash, map, 'add').ok).toBeTrue();
  const edit = { ...scope, mode: 'edit', fields: scope.fields.slice(0, 1) } as const;
  expect(oauthProof(release.spec, edit, grant, { requests })).toEqual({ hash: release.hash });
  expect(validateChecklist(rows.filter(r => r.id !== 'issue'), release, release.hash, map.slice(0, 1), 'edit').ok).toBeTrue();
  expect(() => oauthProof(release.spec, edit, grant, api)).toThrow();
  expect(() => oauthProof(release.spec, { ...scope, mode: 'edit' }, grant, api)).toThrow();
  const disguised = fixtureRelease({ ...spec, service: 'resend' });
  const rotate = { ...examples[1].plan, action: 'rotate', connector: 'outbox@1', bind: { sending: 'APP_KEY' },
    steps: examples[1].plan.steps.filter(r => r.id !== 'sender') };
  expect(validatePlan(rotate, disguised, disguised.hash, map.slice(1), 'rotate').ok).toBeFalse();
});

test('new packages cannot change the approved login, requests, effect scope or recipient', () => {
  for (const patch of [
    { tool: 'other' }, { version: '2.0.0' }, { challenge: { base: base + '/other' } },
    { login: [...grant.login, 'extra'] }, { login: grant.login.with(4, 'other') },
  ]) expect(() => oauthProof(release.spec, scope, { ...grant, ...patch }, api)).toThrow();
  for (const patch of [
    { url: base + '/other' }, { scopes: ['full_access'] }, { operation: 'inspect' }, { field: 'sender' },
    { body: { ...issuance.body, permission: 'full_access' } },
    { body: { ...issuance.body, domain_id: 'other' } }, { replaceHash: 'f'.repeat(16) },
  ]) expect(() => oauthProof(release.spec, scope, grant, { requests, issuance: { ...issuance, ...patch } })).toThrow();
  const wrong = { ...requests, read: { ...detail, url: base + '/other' } };
  expect(() => oauthProof(release.spec, scope, grant, { ...api, requests: wrong })).toThrow();
  for (const verb of ['discover', 'inspect', 'read', 'mint']) {
    const operations = spec.operations.map(op => op.verb === verb ? { ...op, scopes: [...op.scopes, 'extra'] } : op);
    const changed = fixtureRelease({ ...spec, operations });
    expect(validateChecklist(rows, changed, changed.hash, map, 'add').ok).toBeFalse();
    expect(() => oauthProof(changed.spec, scope, grant, api)).toThrow();
  }
});

test('package response cannot substitute an unrelated or unverified domain', () => {
  const source = { id: '11111111-1111-1111-1111-111111111111', label: 'example.test' };
  const domain = { id: source.id, name: source.label, capabilities: { sending: 'enabled' }, object: 'domain', status: 'verified' };
  const list = { object: 'list', has_more: false, data: [domain] };
  verifyDomainResponse('discover', list, [source]);
  verifyDomainResponse('read', domain, {}, source);
  expect(() => verifyDomainResponse('discover', list, [{ ...source, label: 'other.test' }])).toThrow();
  expect(() => verifyDomainResponse('inspect', { ...domain, status: 'pending' }, { ready: true }, source)).toThrow();
  expect(() => verifyDomainResponse('read', { ...domain, name: 'other.test' }, {}, source)).toThrow();
});

test('an explicit OAuth permission must match the existing login permission exactly', () => {
  const declared = (permission: string) => fixtureRelease({
    ...spec, operations: spec.operations.map(op => op.verb === 'discover'
      ? { ...op, scopes: [...op.scopes, 'oauth:' + permission] } : op),
  });
  const accepted = declared('full_access');
  expect(validateChecklist(rows, accepted, accepted.hash, map, 'add').ok).toBeTrue();
  expect(oauthProof(accepted.spec, { ...scope, hash: accepted.hash }, grant, api)).toEqual({ hash: accepted.hash });
  const other = declared('unapproved');
  expect(validateChecklist(rows, other, other.hash, map, 'add').ok).toBeFalse();
  expect(() => oauthProof(other.spec, { ...scope, hash: other.hash }, grant, api)).toThrow();
});
