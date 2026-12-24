import { base, oauth } from './fixtures/transportProfiles';
import { oauthGrant, readProfiles } from '../../src/portable/transportPolicy';
import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { authenticatedAccount, authorizedToken, registeredClient } from '../../src/portable/oauthTool';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const header = { alg: 'ES256', kid: 'test' };
const keys = { keys: [{ ...publicKey.export({format:'jwk'}), ...header }] };
const issuer = base;
const { foreignIssuer } = testData<Readonly<{ foreignIssuer: string }>>('oauth.json');
const auth = oauth.cli.authentication;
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
const claims = oauthGrant(oauth.cli.login).paths;
const account = (jwt: string) => authenticatedAccount(jwt, keys, auth, 'client', claims, oauth.cli.labels);
test('OAuth binds the session to a signed account and rejects conflicting or missing identities', () => {
  expect(account(token(primary))).toEqual({account:'right',expires:exp*1000});
  expect(account(token(named))).toMatchObject({accountLabel:'Example team'});
  expect(authenticatedAccount(token(named), keys, auth, 'client',
    claims.slice(0, 1), {})).not.toHaveProperty('accountLabel');
  expect(account(token({...alternate,name:'Other user'}))).not.toHaveProperty('accountLabel');
  for (const extra of [conflict,{client_id:undefined},{client_id:'wrong'},{iss:foreignIssuer},{exp:1}])
    expect(() => account(token({...alternate, ...extra}))).toThrow('ACCOUNT_UNVERIFIED');
  expect(() => account(token({unrelated:'untrusted'}))).toThrow('ACCOUNT_UNVERIFIED');
  const [head, , signature] = token(alternate).split('.');
  expect(() => account([head,encode({...changed,iss:issuer,exp}),signature].join('.'))).toThrow('ACCOUNT_UNVERIFIED');
});

test('registration follows the pinned client identifier constraint and always checks the callback', () => {
  const { clientId, invalidClientId } = testData<Readonly<{ clientId: string; invalidClientId: string }>>('oauth.json');
  const redirect = 'https://example.test/callback';
  const client = { client_id: clientId, token_endpoint_auth_method: 'none', redirect_uris: [redirect] };
  expect(registeredClient(oauth, client, redirect)).toBe(clientId);
  for (const patch of [{client_id:invalidClientId}, {client_id:'bad/id'}, {token_endpoint_auth_method:'basic'},
    {redirect_uris:[redirect,redirect]}, {redirect_uris:[redirect + '/other']}]) {
    expect(() => registeredClient(oauth, { ...client, ...patch }, redirect)).toThrow('SIGN_IN_FAILED');
  }
  for (const patch of [
    { types: ['text'], inputs: [{ ...oauth.inputs[0], type: 'text' }] },
    {clientIdPattern:'unbounded'}, {clientIdPattern:'^[$'}, {clientIdPattern:undefined},
    {clientIdPattern:'^.*$'}, {clientIdPattern:'^(?=a).+$'},
    {cli:{...oauth.cli,authentication:{...auth,issuer:foreignIssuer}}},
    {cli:{...oauth.cli,authentication:{...auth,clientClaim:'never'}}},
    {cli:{...oauth.cli,authentication:undefined}},
    {cli:{...oauth.cli,issuance:{...oauth.cli.issuance,replacement:{field:'input'}}}},
    {cli:{...oauth.cli,login:[...oauth.cli.login,'not a claim']}},
    {issuance:{scopes:['duplicate','duplicate']}},
    {cli:{...oauth.cli,errors:{ paths:['failure'], codes:{invalid:'success'} }}}]) {
    expect(readProfiles({version:1,profiles:[{ ...oauth, ...patch }]})).toEqual([]);
  }
});

test('token requirements are set by each release, mismatches always fail', () => {
  const plain = { token_type:'Bearer', access_token:'opaque' };
  const scoped = { ...plain, scope:oauth.scope };
  const renewed = { ...scoped, refresh_token:'renewal' };
  const alternate = { ...auth, scope:'optional', refresh:'required', clientClaim:'optional' } as const;
  expect(authorizedToken(auth,scoped,oauth.scope)).toBe('opaque');
  expect(authorizedToken(alternate,{...plain,refresh_token:'renewal'},oauth.scope)).toBe('opaque');
  for (const result of [plain,renewed,{...scoped,scope:'other'},{...scoped,token_type:'other'}])
    expect(() => authorizedToken(auth,result,oauth.scope)).toThrow();
  for (const result of [plain,scoped,{...renewed,scope:'other'},{...renewed,token_type:'other'}])
    expect(() => authorizedToken(alternate,result,oauth.scope)).toThrow();
  const verify = (client_id?: string) =>
    authenticatedAccount(token({ ...primary,client_id }), keys, alternate, 'client', claims, oauth.cli.labels);
  expect(verify()).toMatchObject({ account:'right' });
  expect(() => verify('another')).toThrow('ACCOUNT_UNVERIFIED');
});
