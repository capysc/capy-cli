import { isDeepStrictEqual } from 'node:util';
import { matchesReadScopes } from './inputRules';
import type { Spec } from './definition';
import type { Scope, localGrant } from './localTool';
import { candidate, hasMarker, identity, installed, marked, matches, refuse, sameScopes, validId, valueAt,
  type OAuth, type Profiles } from './transportPolicy';

type Grant = ReturnType<typeof localGrant>;
type Row = Readonly<Record<string, unknown>>;
const object = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Row : refuse();
export const oauthScope = 'runner:oauth-pkce';

export function oauthProfile(spec: Spec, access: string, profiles: Profiles = installed) {
  const ops = spec.operations.filter(op => op.access.includes(access));
  const profile = candidate(spec, access, profiles);
  const inspect = ops.find(op => op.verb === 'inspect');
  const read = ops.find(op => op.verb === 'read');
  const mint = ops.find(op => op.verb === 'mint');
  if (profile?.protocol !== 'oauth-pkce' || !read?.fields.length) return;
  const verbs = ['discover', 'read', ...(profile.inspect ? ['inspect'] : []), ...(mint ? ['mint'] : [])];
  if (!sameScopes(ops.map(op => op.verb), verbs) || (profile.inspect &&
      (!inspect || inspect.fields.length !== 0 || !sameScopes(inspect.scopes, profile.inspect)))) return;
  const fields = spec.fields.filter(f => read.fields.includes(f.field));
  if (fields.length !== read.fields.length ||
      (mint && (mint.fields.length !== 1 || read.fields.includes(mint.fields[0]) || !spec.fields.some(f =>
        f.field === mint.fields[0] && f.type === 'secret' && f.exposure === 'server')))) return;
  if (!ops.every(op => op.resource === profile.resource) ||
      !fields.every(f => f.exposure === profile.exposure && profile.types.includes(f.type)) ||
      !matchesReadScopes(spec, read, profile) ||
      (mint && (!profile.issuance || !sameScopes(mint.scopes, profile.issuance.scopes)))) return;
  return profile;
}

export function oauthRoute(spec: Spec, access: string, profiles: Profiles = installed) {
  if (!marked(spec, 'oauth-pkce')) return 'legacy';
  return oauthProfile(spec, access, profiles) ? 'oauth-pkce' : 'unsupported';
}

export function supportsReplacement(spec: Spec, access: string, fields: readonly string[], profiles: Profiles = installed) {
  if (hasMarker(spec)) return false;
  const replacement = oauthProfile(spec, access, profiles)?.cli.issuance?.replacement;
  const mint = spec.operations.find(op => op.verb === 'mint' && op.access.includes(access));
  return !!replacement && isDeepStrictEqual(fields, [replacement.field]) &&
    mint?.id === replacement.operation && isDeepStrictEqual(mint.fields, fields);
}

export function oauthProof(spec: Spec, scope: Scope, grant: Pick<Grant,
    'access' | 'challenge' | 'login' | 'tool' | 'version'>, api: Row, profiles: Profiles = installed) {
  const profile = oauthProfile(spec, grant.access, profiles);
  if (!profile) return refuse();
  const ops = spec.operations.filter(op => op.access.includes(grant.access));
  const outputs = ops.filter(op => op.verb === 'read' || op.verb === 'mint').flatMap(op => op.fields);
  if (!scope.fields.length || scope.fields.some(m => !outputs.includes(m.field) ||
      /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(m.variable))) return refuse();
  const requests = Object.fromEntries(ops.filter(op => op.verb !== 'mint').map(op => [op.id,
    { method: 'GET', url: profile.cli.requests[op.verb] }]));
  if (grant.tool !== profile.tool || grant.version !== profile.exact ||
      !isDeepStrictEqual(grant.challenge, { base: profile.endpoint }) ||
      !isDeepStrictEqual(grant.login, profile.cli.login) || !isDeepStrictEqual(requests, api.requests)) return refuse();
  const mint = ops.find(op => op.verb === 'mint');
  if (mint && scope.fields.some(m => mint.fields.includes(m.field))) {
    const policy = profile.cli.issuance;
    if (!policy || !profile.issuance || (scope.mode !== 'add' && scope.mode !== 'edit')) return refuse();
    const proposed = object(api.issuance);
    const payload = object(proposed.body);
    const body = Object.fromEntries(Object.entries(policy.body).map(([key, rule]) => {
      if (rule !== '{label}') return [key, rule];
      const label = payload[key];
      if (typeof label !== 'string' || !label.trim() || /[{}\p{C}]/u.test(label)) return refuse();
      return [key, label];
    }));
    const { replaceHash } = proposed;
    if (scope.mode === 'edit' && (!supportsReplacement(spec, grant.access, scope.fields.map(m => m.field), profiles) ||
        typeof replaceHash !== 'string' || !/^[a-f0-9]{16}$/.test(replaceHash))) return refuse();
    if (!isDeepStrictEqual(proposed, {
      operation: mint.id, field: mint.fields[0], url: policy.url, scopes: profile.issuance.scopes,
      body, ...(scope.mode === 'edit' ? { replaceHash } : {}),
    })) return refuse();
  } else if (api.issuance !== undefined) return refuse();
  return { profile, wire: marked(spec, 'oauth-pkce') ? { hash: scope.hash } : undefined };
}

// The package input ABI calls this attribute "label". Only the authenticated
// row can supply it. Missing presentation metadata never invalidates an ID.
function sourceAttribute(policy: OAuth['cli']['source'], row: unknown) {
  const value = valueAt(row, policy.label);
  return typeof value === 'string' ? value : '';
}

// A handler may narrow discovery. It cannot invent membership, supply
// display text or report successful verification prematurely.
export function verifySource(policy: OAuth['cli']['source'], verb: 'discover' | 'inspect' | 'read',
  response: unknown, output: unknown, resource?: Readonly<{ id: string }>) {
  const result = object(response);
  if (verb === 'discover') {
    const list = valueAt(result, policy.list);
    if (!matches(result, policy.envelope) || !Array.isArray(list) || !Array.isArray(output)) return refuse();
    const sources = output.map(item => {
      const { id, account_id } = object(item);
      const rows = list.filter(entry => identity(entry, policy) === id);
      if (!validId(id, policy) || rows.length !== 1 || !matches(rows[0], policy.required) ||
          typeof account_id !== 'string') return refuse();
      return { id, account_id, label: sourceAttribute(policy, rows[0]) };
    });
    if (new Set(sources.map(s => s.id)).size !== sources.length) return refuse();
    return sources;
  }
  if (!resource || !validId(resource.id, policy) || identity(result, policy) !== resource.id ||
      !matches(result, policy.detail) || !matches(result, policy.required)) return refuse();
  if ((verb === 'read' || object(output).ready) && !matches(result, policy.ready)) return refuse();
}
