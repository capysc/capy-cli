import { base, oauth } from './fixtures/transportProfiles';
import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { authenticatedAccount } from '../../src/portable/oauthTool';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const header = { alg: 'ES256', kid: 'test' };
const keys = { keys: [{ ...publicKey.export({format:'jwk'}), ...header }] };
const issuer = base;
const exp = Math.floor(Date.now()/1000) + 600;
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const token = (claims: Readonly<Record<string, unknown>>) => {
  const unsigned = encode(header) + '.' + encode({ iss: issuer, client_id:'client', exp, ...claims });
  return unsigned + '.' + sign('sha256', Buffer.from(unsigned), {
    key: privateKey, dsaEncoding:'ieee-p1363',
  }).toString('base64url');
};
import { testData } from '../connectorTestData';
const { primary, named, alternate, conflict, changed } =
  testData<Readonly<Record<string, Readonly<Record<string, unknown>>>>>('claims.json');
const claims = oauth.cli.login.slice(5);
const account = (jwt: string) => authenticatedAccount(jwt, keys, issuer, 'client', claims, oauth.cli.labels);
test('OAuth binds the session to a signed account and rejects conflicting or missing identities', () => {
  expect(account(token(primary))).toEqual({account:'right',expires:exp*1000});
  expect(account(token(named))).toMatchObject({accountLabel:'Example team'});
  expect(authenticatedAccount(token(named), keys, issuer, 'client',
    claims.slice(0, 1), {})).not.toHaveProperty('accountLabel');
  expect(account(token({...alternate,name:'Other user'}))).not.toHaveProperty('accountLabel');
  for (const extra of [conflict,{client_id:'wrong'},{iss:'https://other.example'},{exp:1}])
    expect(() => account(token({...alternate, ...extra}))).toThrow('ACCOUNT_UNVERIFIED');
  expect(() => account(token({email:'name@example.com'}))).toThrow('ACCOUNT_UNVERIFIED');
  const [head, , signature] = token(alternate).split('.');
  expect(() => account([head,encode({...changed,iss:issuer,exp}),signature].join('.'))).toThrow('ACCOUNT_UNVERIFIED');
});
