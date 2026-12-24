import { isDeepStrictEqual } from 'node:util';
import type { Spec } from './definition';
import type { Scope, localGrant } from './localTool';

type Grant = ReturnType<typeof localGrant>;
type Row = Readonly<Record<string, unknown>>;
const refuse = (): never => { throw Error('RUNNER_UNAVAILABLE'); };
const sameScopes = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length && expected.every(s => actual.includes(s));
const issuer = 'https://api.resend.com';
const readScope = 'domains:read';
const issueScope = 'api-keys:create:sending_access';

export const oauthCapability = {
  scope: 'runner:oauth-pkce', tool: 'oauth-pkce', version: '1.0.0',
  endpoint: issuer + '/oauth/authorize', permission: 'full_access',
  login: [issuer + '/oauth/register', issuer + '/oauth/token', issuer + '/oauth/revoke',
    issuer + '/.well-known/jwks.json', 'full_access', 'team_id', 'teamId', 'team.id'],
} as const;

// Package scope names request an existing transport. They cannot change its
// issuer, expose private API outputs or add another effect.
export function oauthRoute(spec: Spec, access: string) {
  const policy = oauthCapability;
  const ops = spec.operations;
  if (!ops.some(op => op.scopes.includes(policy.scope))) return 'legacy';
  const route = spec.access.find(a => a.id === access);
  const discover = ops.find(op => op.verb === 'discover');
  // Some packages also spell out the exact permission already pinned by
  // the transport. No alternative or additional OAuth permission is valid.
  const explicit = 'oauth:' + policy.permission;
  const discoveryScopes = [readScope, policy.scope, ...(discover?.scopes.includes(explicit) ? [explicit] : [])];
  const inspect = ops.find(op => op.verb === 'inspect');
  const read = ops.find(op => op.verb === 'read');
  const mint = ops.find(op => op.verb === 'mint');
  if (spec.access.length !== 1 || route?.method !== 'api' || route.auth !== 'tool_login' ||
      route.tool !== policy.tool || !spec.tools.some(t => t.name === policy.tool && t.exact === policy.version) ||
      !spec.hosts.includes(new URL(issuer).hostname) || ops.length !== (mint ? 4 : 3) ||
      ops.some(op => op.resource !== 'domain' || !op.access.includes(access)) ||
      !discover || discover.fields.length || !sameScopes(discover.scopes, discoveryScopes) ||
      !inspect || inspect.fields.length || !sameScopes(inspect.scopes, [readScope]) || !read || !read.fields.length)
    return 'unsupported';
  const fields = spec.fields.filter(f => read.fields.includes(f.field));
  const emails = fields.filter(f => f.type === 'email').map(f => 'runner:email-domain:' + f.field);
  if (fields.length !== read.fields.length || fields.some(f => f.exposure !== 'server' ||
      !['email', 'text'].includes(f.type)) || !sameScopes(read.scopes, [readScope, ...emails])) return 'unsupported';
  if (mint && (mint.fields.length !== 1 || !sameScopes(mint.scopes, [issueScope]) ||
      read.fields.includes(mint.fields[0]) || !spec.fields.some(f =>
        f.field === mint.fields[0] && f.type === 'secret' && f.exposure === 'server'))) return 'unsupported';
  return 'oauth-pkce';
}

// Refuse a different login or effect before any registration or access.
// The ordinary OAuth runner also checks the live package requests against
// these grant templates and revalidates the grant before each effect.
export function oauthProof(spec: Spec, scope: Scope, grant: Pick<Grant,
    'access' | 'challenge' | 'login' | 'tool' | 'version'>, api: Row) {
  const route = oauthRoute(spec, grant.access);
  if (route === 'legacy') return;
  const { endpoint, tool, version, login } = oauthCapability;
  const reads = spec.operations.filter(op => op.verb !== 'mint');
  const requests = Object.fromEntries(reads.map(op => [op.id,
    { method: 'GET', url: issuer + (op.verb === 'discover' ? '/domains?limit=100' : '/domains/{resource}') }]));
  if (route === 'unsupported' || grant.tool !== tool || grant.version !== version ||
      grant.challenge.base !== endpoint || !isDeepStrictEqual(grant.login, login) ||
      !isDeepStrictEqual(requests, api.requests)) return refuse();
  const mint = spec.operations.find(op => op.verb === 'mint');
  if (mint && scope.fields.some(m => mint.fields.includes(m.field))) {
    const body = (api.issuance as Row | undefined)?.body as Row | undefined;
    if (scope.mode !== 'add' || typeof body?.name !== 'string' || !body.name.trim() ||
        !isDeepStrictEqual(api.issuance, {
          operation: mint.id, field: mint.fields[0], url: issuer + '/api-keys', scopes: [issueScope],
          body: { name: body.name, permission: 'sending_access', domain_id: '{resource}' },
        })) return refuse();
  } else if (api.issuance !== undefined) return refuse();
  return { hash: scope.hash };
}

const object = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Row : refuse();

// A package may filter authorized domains. It cannot relabel a domain, claim
// a different account or make an unverified source eligible for issuance.
export function verifyDomainResponse(verb: 'discover' | 'inspect' | 'read', response: unknown,
  output: unknown, resource?: Readonly<{ id: string; label: string }>) {
  const result = object(response);
  if (verb === 'discover') {
    if (result.object !== 'list' || result.has_more !== false || !Array.isArray(result.data) ||
        !Array.isArray(output)) return refuse();
    const domains = result.data.map(object);
    for (const item of output) {
      const source = object(item);
      const matches = domains.filter(entry => entry.id === source.id);
      if (typeof source.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(source.id) ||
          matches.length !== 1 || matches[0].name !== source.label || source.account_label !== undefined ||
          object(matches[0].capabilities).sending !== 'enabled') return refuse();
    }
    return;
  }
  if (!resource || result.object !== 'domain' || result.id !== resource.id ||
      result.name !== resource.label || object(result.capabilities).sending !== 'enabled') return refuse();
  if ((verb === 'read' || object(output).ready) && result.status !== 'verified') return refuse();
}
