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
const redirect = 'https://staging-keep.capy.sc/flow/oauth/callback';
const stop = (reason = 'RUNNER_UNAVAILABLE'): never => { throw Error(reason); };
const row = (x: unknown): Row => x && typeof x === 'object' && !Array.isArray(x) ? x as Row : stop();
const identifier = (x: unknown): x is string => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(x);
const field = (input: unknown, key: string): unknown => input && typeof input === 'object' && Object.hasOwn(input,key)
  ? (input as Row)[key] : undefined;

// A profile name, an email address and a domain are not account identities.
// Only use signed claims explicitly named by both the connector and the local grant.
export function authenticatedAccount(token: string, jwks: unknown, issuer: string, client: string, paths: readonly string[]) {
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
  const identities = paths.map(path => path.split('.').reduce<unknown>(field, claims)).filter(x => x !== undefined);
  const account = identities[0];
  if (!identifier(account) || identities.some(value => value !== account) ||
      claims.iss !== issuer || (claims.client_id !== undefined && claims.client_id !== client) ||
      typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= Date.now() ||
      (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf * 1000 > Date.now())))
    return stop('ACCOUNT_UNVERIFIED');
  // Signed display names are hints only. Only the verified team identifier binds access.
  const team = field(claims.team,'id') === account ? field(claims.team,'name') : undefined;
  const label = team ?? (claims.team_id === account ? claims.team_name : undefined)
    ?? (claims.teamId === account ? claims.teamName : undefined);
  return {account, expires: claims.exp * 1000, ...(typeof label === 'string' ? {accountLabel:label} : {})};
}

const form = (values: Readonly<Record<string,string>>) => ({method:'POST',body:new URLSearchParams(values)});
async function request(url: string, options: RequestInit = {}, stage: ProviderStage = 'signin') {
  const response = await fetch(url, {...options,redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'User-Agent':'Capy-Connector/1.0', ...options.headers}}).catch(() => { throw new ProviderFailure('unavailable', stage); });
  return providerResponse(response, stage);
}

// Implement the same discover/login contract as terminal tools. Connector code
// describes every endpoint. It never receives the verifier, code or tokens.
export async function oauthTool(release: Portable, scope: Scope, grant: Grant) {
  const {spec} = release;
  const route = spec.access.find(a => a.id === grant.access);
  const mint = spec.operations.find(op => op.verb === 'mint' && op.access.includes(grant.access));
  const secret = mint?.fields.length === 1 ? mint.fields[0] : undefined;
  if (release.hash !== scope.hash || scope.version !== spec.version || scope.mode === 'configure' ||
      !scope.fields.length || scope.fields.some(m => !spec.fields.some(f => f.field === m.field && (f.type === 'email' || f.type === 'text' || (f.type === 'secret' && f.field === secret)) &&
        f.exposure === 'server') || /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(m.variable)) ||
      route?.method !== 'api' || route.auth !== 'tool_login' || route.tool !== 'oauth-pkce' ||
      grant.tool !== route.tool || grant.version !== '1.0.0' || grant.file !== process.execPath ||
      !spec.tools.some(t => t.name === route.tool && t.exact === grant.version) || !('api' in grant)) return stop();
  const policy = row(grant.api);
  const requests = row(policy.requests);
  const mintPolicy = secret && scope.fields.some(m => m.field === secret) ? row(policy.issuance) : undefined;
  const replaceHash = mintPolicy?.replaceHash;
  if (mintPolicy && scope.mode === 'edit' &&
      (spec.service !== 'resend' || secret !== 'sending' || scope.fields.length !== 1 ||
       mintPolicy.url !== 'https://api.resend.com/api-keys' || mintPolicy.operation !== 'issue' ||
       !isDeepStrictEqual(mintPolicy.scopes, ['api-keys:create:sending_access']) ||
       !isDeepStrictEqual(mintPolicy.body, {name:row(mintPolicy.body).name,permission:'sending_access',domain_id:'{resource}'}) ||
       typeof replaceHash !== 'string' || !/^[a-f0-9]{16}$/.test(replaceHash))) return stop();
  if (mintPolicy && (mintPolicy.operation !== mint?.id || mintPolicy.field !== secret ||
      !isDeepStrictEqual(mintPolicy.scopes, mint?.scopes) || (scope.mode === 'add' && replaceHash !== undefined))) return stop();
  const replacement = typeof replaceHash === 'string' ? replaceHash : undefined;
  const invoke = await operationRunner(release);
  const login = invoke('discover',route.id,{phase:'login'});
  const endpoint = grant.challenge.base;
  if (!isDeepStrictEqual(login,{tool:grant.tool,args:grant.login,challenge:endpoint,reply:'sealed_verification_code'}))
    return stop();
  const issuer = new URL(endpoint).origin;
  const [registration,exchange,revocation,keyset,permission,...paths] = grant.login;
  if (endpoint !== issuer+'/oauth/authorize' || !paths.length || !paths.every(p=>/^[a-zA-Z_][a-zA-Z0-9_.]{0,63}$/.test(p)) ||
      !/^[a-zA-Z0-9._:-]{1,80}$/.test(permission) ||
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
      body:JSON.stringify({client_name:'Capy staging',redirect_uris:[redirect],token_endpoint_auth_method:'none',
        grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:permission})})).json());
    const clientId = client.client_id;
    if (typeof clientId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(clientId) ||
        client.token_endpoint_auth_method !== 'none' || !isDeepStrictEqual(client.redirect_uris,[redirect])) return stop('SIGN_IN_FAILED');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    await guard();
    const answer = await code(run,spec.service,{protocol:'oauth-pkce',session:randomUUID(),challenge,clientId,endpoint,scope:permission},deadline);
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
      if (token.scope !== undefined && token.scope !== permission) throw new ProviderFailure('scope', 'signin');
      const access = token.access_token;
      if (typeof access !== 'string' || typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer' ||
          typeof refresh !== 'string' || !refresh) return stop('SIGN_IN_FAILED');
      await guard();
      const {account,expires,accountLabel} = authenticatedAccount(access,await (await request(keyset)).json(),issuer,clientId,paths);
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
            const output = invoke('mint', route.id, {phase:'response',account_id:account,resource,response:await response.json()});
            const value = row(output)[name];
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
