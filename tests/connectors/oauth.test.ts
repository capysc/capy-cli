import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { authenticatedAccount } from '../../src/portable/oauthTool';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const header = { alg: 'ES256', kid: 'test' };
const keys = { keys: [{ ...publicKey.export({format:'jwk'}), ...header }] };
const issuer = 'https://api.resend.com';
const exp = Math.floor(Date.now()/1000) + 600;
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const token = (claims: Readonly<Record<string, unknown>>) => {
  const unsigned = encode(header) + '.' + encode({ iss: issuer, client_id:'client', exp, ...claims });
  return unsigned + '.' + sign('sha256', Buffer.from(unsigned), {
    key: privateKey, dsaEncoding:'ieee-p1363',
  }).toString('base64url');
};
const account = (jwt: string) => authenticatedAccount(jwt, keys, issuer, 'client', ['team_id', 'team.id'], 'resend');
test('OAuth binds the session to a signed account and rejects conflicting or missing identities', () => {
  expect(account(token({ team:{ id:'right' } }))).toEqual({account:'right',expires:exp*1000});
  expect(account(token({ team:{ id:'right',name:'Example team' } }))).toMatchObject({accountLabel:'Example team'});
  expect(authenticatedAccount(token({team:{id:'right',name:'Example team'}}), keys, issuer, 'client',
    ['team.id'], 'other')).not.toHaveProperty('accountLabel');
  expect(account(token({team_id:'right',name:'Other user'}))).not.toHaveProperty('accountLabel');
  for (const extra of [{team:{id:'wrong'}},{client_id:'wrong'},{iss:'https://other.example'},{exp:1}])
    expect(() => account(token({team_id:'right', ...extra}))).toThrow('ACCOUNT_UNVERIFIED');
  expect(() => account(token({email:'name@example.com'}))).toThrow('ACCOUNT_UNVERIFIED');
  const [head, , signature] = token({team_id:'right'}).split('.');
  expect(() => account([head,encode({team_id:'other',iss:issuer,exp}),signature].join('.'))).toThrow('ACCOUNT_UNVERIFIED');
});
