import { expect, test } from 'bun:test';
import { checkedEmail, checkDomainFields, emailRule, selectedEmailDomain } from '../../src/portable/domainEmail';
import { checkedRequest } from '../../src/commands/fromConnector';
import { mappings } from '../../src/commands/portableRetrieval';

const spec = {
  operations: [{ id: 'domains', verb: 'discover', resource: 'domain', access: ['login'], fields: [], scopes: [] }],
  fields: ['outbound', 'reply'].map(field => ({ field, type: 'email', label: field, exposure: 'server' })),
};
const options = { from: 'approved', hash: 'a'.repeat(64), definitionVersion: '1', emailDomain: ['outbound'] };

test('agent can bind a selected domain to the sending input with any app variable name on Add or Edit', () => {
  for (const variable of ['SENDER_EMAIL', 'EMAIL_FROM_ADDRESS', 'QUILL_FOO']) {
    for (const mode of ['add', 'edit'] as const) {
      const req = checkedRequest(mode, [variable], { ...options, map: ['outbound=' + variable] });
      expect(req.emailDomain).toEqual(['outbound']);
      checkDomainFields(spec, mappings(mode, req.map), req.emailDomain);
    }
  }
});

test('one rule works before submit and on receipt, preserving the local part and allowing a different reply-to', () => {
  const domain = 'mail.example.test';
  const rule = emailRule(domain);
  expect(rule.hint).toContain('@mail.example.test');
  const valid = new RegExp(rule.pattern, 'u');
  for (const value of ['wrong@garbage.test', 'a@example.test', 'a@sub.mail.example.test', 'a@mail.example.test.evil',
    'a@mailXexample.test', 'a@@mail.example.test', 'a b@mail.example.test', 'a..b@mail.example.test', 'a'.repeat(65) + '@' + domain]) {
    expect(valid.test(value)).toBe(false);
    expect(() => checkedEmail(value, domain)).toThrow();
  }
  expect(valid.test('Ab.c+news@MAIL.EXAMPLE.TEST')).toBe(true);
  expect(checkedEmail('Ab.c+news@MAIL.EXAMPLE.TEST', domain)).toBe('Ab.c+news@mail.example.test');
  expect(selectedEmailDomain('sender', undefined, domain)).toBeUndefined();
  expect(selectedEmailDomain('outbound', ['reply'], domain)).toBeUndefined();
  const req = checkedRequest('add', ['SENDER_EMAIL', 'CONTACT'], { ...options, map: ['outbound=SENDER_EMAIL', 'reply=CONTACT'] });
  const entries = mappings('add', req.map);
  checkDomainFields(spec, entries, req.emailDomain);
  expect(entries.map(({ field }, i) => checkedEmail(i ? 'help@elsewhere.test' : 'info@mail.example.test',
    selectedEmailDomain(field, req.emailDomain, domain)))).toEqual(['info@mail.example.test', 'help@elsewhere.test']);
});

test('only mapped email fields on domain resources may be constrained', () => {
  const map = [{ field: 'outbound' }];
  for (const invalid of [['unknown'], ['SENDER_EMAIL'], ['outbound', 'outbound'], ['reply']])
    expect(() => checkDomainFields(spec, map, invalid)).toThrow();
  expect(() => checkDomainFields({ ...spec, fields: spec.fields.map(f => ({ ...f, type: 'text' })) }, map, ['outbound'])).toThrow();
  expect(() => checkDomainFields({ ...spec, operations: [] }, map, ['outbound'])).toThrow();
  for (const bad of ['example.*', 'mail.example.test|evil', '', 'a@b.com', '-mail.test'])
    expect(() => emailRule(bad)).toThrow();
});
