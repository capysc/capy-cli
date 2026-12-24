import { oauthProof, verifySource } from './oauthCapability';
import { activeConnectorDeployment } from '../config/connectorDeployment';
import { oauthGrant, valueAt, type OAuth } from './transportPolicy';
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { apiTool, type ApiHost } from './apiTool';
import { operationRunner, type Portable } from './exercise';
import { localGrant, type Scope } from './localTool';
import { issuedCredential } from './issuedCredential';
import { ProviderFailure, providerResponse, type ProviderStage } from './providerFailure';
import { code } from './toolLogin';

type Row = Readonly<Record<string, unknown>>;
type Grant = ReturnType<typeof localGrant>;
const stop = (reason = 'RUNNER_UNAVAILABLE'): never => { throw Error(reason); };
const row = (x: unknown): Row => x && typeof x === 'object' && !Array.isArray(x) ? x as Row : stop();
type Authentication = OAuth['cli']['authentication'];
const identifier = (x: unknown): x is string => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(x);
const field = (input: unknown, key: string): unknown => input && typeof input === 'object' && Object.hasOwn(input,key)
  ? (input as Row)[key] : undefined;

// Only use signed account claims explicitly named by both the connector and the local grant.
export function authenticatedAccount(token: string, jwks: unknown, auth: Authentication, client: string,
  paths: readonly string[], labels: OAuth['cli']['labels']) {
  const [header, body, signature, ...extra] = token.split('.');
  const parse = (part: string) => row(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
  const h = parse(header);
  const keys = row(jwks).keys;
  if (!signature || extra.length || h.alg !== 'ES256' || !identifier(h.kid) || h.crit || !Array.isArray(keys)) return stop('ACCOUNT_UNVERIFIED');
  const matches = keys.map(row).filter(k => k.kid === h.kid && k.kty === 'EC' && k.crv === 'P-256' && k.alg === h.alg);
  if (matches.length !== 1 || !verify('sha256', Buffer.from(header + '.' + body), {
    key: createPublicKey({key: matches[0],format:'jwk'}),dsaEncoding:'ieee-p1363',
  },Buffer.from(signature,'base64url'))) return stop('ACCOUNT_UNVERIFIED');
  const claims = parse(body);
  const identities = paths.map(path => valueAt(claims, path)).filter(x => x !== undefined);
  const account = identities[0];
  if (!identifier(account) || identities.some(value => value !== account) ||
      claims.iss !== auth.issuer || ((auth.clientClaim === 'required' || claims.client_id !== undefined) && claims.client_id !== client) ||
      typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= Date.now() ||
      (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf * 1000 > Date.now())))
    return stop('ACCOUNT_UNVERIFIED');
  const label = Object.entries(labels).filter(([path]) => paths.includes(path) && valueAt(claims, path) === account)
    .map(([, path]) => valueAt(claims, path)).find(value => typeof value === 'string');
  return {account, expires: claims.exp * 1000, ...(typeof label === 'string' ? {accountLabel:label} : {})};
}

const form = (values: Readonly<Record<string,string>>) => ({method:'POST',body:new URLSearchParams(values)});
export function registeredClient(profile: OAuth, client: Row, redirect: string) {
  const id = client.client_id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._~-]{0,127}$/.test(id) ||
      !new RegExp(profile.clientIdPattern, 'u').test(id) || client.token_endpoint_auth_method !== 'none' ||
      !isDeepStrictEqual(client.redirect_uris, [redirect])) return stop('SIGN_IN_FAILED');
  return id;
}

export function authorizedToken(auth: Authentication, token: Row, permission: string) {
  if ((auth.scope === 'required' || token.scope !== undefined) && token.scope !== permission)
    throw new ProviderFailure('scope', 'signin');
  if (typeof token.access_token !== 'string' || !token.access_token || typeof token.token_type !== 'string' ||
      token.token_type.toLowerCase() !== 'bearer' ||
      (auth.refresh === 'required' ? typeof token.refresh_token !== 'string' || !token.refresh_token :
        token.refresh_token !== undefined)) return stop('SIGN_IN_FAILED');
  return token.access_token;
}

const requestFor = (profile: OAuth) => async (url: string, options: RequestInit = {}, stage: ProviderStage = 'signin') => {
  const response = await fetch(url, {...options,redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'User-Agent':'Capy-Connector/1.0', ...options.headers}}).catch(() => { throw new ProviderFailure('unavailable', stage); });
  return providerResponse(response, stage, profile.cli.errors);
};

// Implement the same discover/login contract as terminal tools. Connector code
// describes every endpoint. It never receives the verifier, code or tokens.
export async function oauthTool(release: Portable, scope: Scope, grant: Grant) {
  const {spec} = release;
  const route = spec.access.find(a => a.id === grant.access);
  const mint = spec.operations.find(op => op.verb === 'mint' && op.access.includes(grant.access));
  const secret = mint?.fields.length === 1 ? mint.fields[0] : undefined;
  if (release.hash !== scope.hash || scope.version !== spec.version || scope.mode === 'configure' ||
      route?.method !== 'api' || route.auth !== 'tool_login' || !route.tool ||
      grant.tool !== route.tool || grant.file !== process.execPath ||
      !spec.tools.some(t => t.name === route.tool && t.exact === grant.version) || !('api' in grant)) return stop();
  const redirect = activeConnectorDeployment().keep + '/flow/oauth/callback';
  const endpoint = grant.challenge.base;
  const issuer = new URL(endpoint).origin;
  const policy = row(grant.api);
  const { profile, wire } = oauthProof(spec, scope, grant, policy);
  const request = requestFor(profile);
  const auth = profile.cli.authentication;
  const requests = row(policy.requests);
  const mintPolicy = secret && scope.fields.some(m => m.field === secret) ? row(policy.issuance) : undefined;
  const replaceHash = mintPolicy?.replaceHash;
  const replacement = typeof replaceHash === 'string' ? replaceHash : undefined;
  const invoke = await operationRunner(release);
  const login = invoke('discover',route.id,{phase:'login'});
  if (!isDeepStrictEqual(login,{tool:grant.tool,args:grant.login,challenge:endpoint,reply:'sealed_verification_code'}))
    return stop();
  const { registration, exchange, revocation, keyset, permission, paths } = oauthGrant(grant.login);
  if (auth.issuer !== issuer || permission !== profile.scope ||
      ![registration,exchange,revocation,keyset].every(u => u.startsWith(issuer+'/') && new URL(u).href===u)) return stop();
  const check = () => { if (!isDeepStrictEqual(localGrant(scope),grant)) stop(); };
  const authenticate = async (...[run, deadline, validate]: Parameters<ApiHost['login']>) => {
    const guard = async () => {
      await validate();
      check();
      if (Date.now() >= deadline) stop('SIGN_IN_FAILED');
    };
    await guard();
    const client = row(await (await request(registration,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({client_name:'Capy',redirect_uris:[redirect],token_endpoint_auth_method:'none',
        grant_types:auth.refresh === 'required' ? ['authorization_code','refresh_token'] : ['authorization_code'],
        response_types:['code'],scope:permission})})).json());
    const clientId = registeredClient(profile, client, redirect);
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    await guard();
    const answer = await code(run,spec.service,{protocol:'oauth-pkce',session:randomUUID(),challenge,clientId,endpoint,scope:permission,...wire},deadline);
    if (!answer) return stop('SIGN_IN_FAILED');
    await guard();
    const token = row(await (await request(exchange,form({grant_type:'authorization_code',client_id:clientId,
      redirect_uri:redirect,code:answer,code_verifier:verifier}))).json());
    const refresh = token.refresh_token;
    const revoke = async () => {
      if (typeof refresh === 'string' && refresh) await request(revocation,form({
        client_id:clientId,token:refresh,token_type_hint:'refresh_token',
      })).catch(()=>console.error(JSON.stringify({code:'OAUTH_REVOCATION_UNCONFIRMED'})));
    };
    try {
      const access = authorizedToken(auth, token, permission);
      await guard();
      const {account,expires,accountLabel} = authenticatedAccount(access,await (await request(keyset)).json(),auth,clientId,paths,profile.cli.labels);
      const active = () => {
        check();
        if (Date.now() >= Math.min(deadline,expires)) throw new ProviderFailure('expired', 'signin');
      };
      const proposal = (resource: Parameters<ApiHost['saved']>[0]) => {
        if (!mintPolicy || !secret || resource.account_id !== account || !identifier(resource.id) ||
            resource.id === '.' || resource.id === '..' || typeof mintPolicy.url !== 'string' ||
            !mintPolicy.url.startsWith(issuer + '/') || new URL(mintPolicy.url).href !== mintPolicy.url)
          return stop();
        const fields = Object.entries(row(mintPolicy.body));
        if (!fields.some(([,v]) => v === '{resource}')) return stop();
        const body = Object.fromEntries(fields.map(([k,v]) =>
          [k, v === '{resource}' ? resource.id : typeof v === 'string' ? v : stop()]));
        return { method: 'POST', url: mintPolicy.url, body } as const;
      };
      const host: ApiHost = {
        account,access:route.id,hash:release.hash,parameters:{},check:active,replaceHash:replacement,
        inputRules: profile.inputs,
        ...(profile.inspect === null ? { inspection: 'absent' as const } : {}),
        verifyResponse: (...args) => verifySource(profile.cli.source, ...args),
        login:async (_run,_until,valid) => { await valid(); active(); return true; },
        expected:(op,resource) => {
          if (op === mint?.id && resource) return proposal(resource);
          const template = row(field(requests,op));
          if (template.method !== 'GET' || typeof template.url !== 'string' || !template.url.startsWith(issuer+'/')) return stop();
          const url = template.url.includes('{resource}') ? template.url.replaceAll('{resource}',
            identifier(resource?.id) && resource.id !== '.' && resource.id !== '..' ? resource.id : stop()) : template.url;
          if (new URL(url).href !== url) return stop();
          return {method:'GET',url};
        },
        request:async (req, stage) => {
          active();
          if (stage === 'issue' || req.method !== 'GET' || !req.url.startsWith(issuer+'/')) return stop();
          const response = await request(req.url,{headers:{Authorization:'Bearer '+access}}, stage);
          return response.json().catch(() => { throw new ProviderFailure('unavailable', stage); });
        },
        saved:async (resource, name) => {
          active();
          if (!mintPolicy || name !== secret || resource.account_id !== account) return stop();
          return issuedCredential(scope, resource, name, replacement).read();
        },
        issue:async (resource, name, approved) => {
          active();
          if (!mintPolicy || name !== secret || !isDeepStrictEqual(approved, proposal(resource))) return stop();
          return issuedCredential(scope, resource, name, replacement).create(async () => {
            active();
            const response = await request(approved.url, {
              method:'POST', headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
              body:JSON.stringify(approved.body),
            }, 'issue');
            const issued: unknown = await response.json();
            const output = invoke('mint', route.id, {phase:'response',account_id:account,resource,response:issued});
            const value = row(output)[name];
            if (!profile.cli.issuance || value !== valueAt(issued, profile.cli.issuance.result)) return stop();
            return typeof value === 'string' ? value : stop();
          });
        },
        seal:async()=>stop(),
      };
      return {...await apiTool(release,host,scope.fields),accountLabel,revoke};
    } catch (error) {
      await revoke();
      throw error;
    }
  };
  return {authenticate,check,expires:grant.expires,cleanup:()=>undefined};
}
