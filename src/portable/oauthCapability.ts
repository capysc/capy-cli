import { isDeepStrictEqual } from 'node:util';
import { matchesReadScopes } from './inputRules';
import type { Spec } from './definition';
import type { Scope } from './localTool';
import { candidate, hasMarker, identity, installed, marked, matches, refuse, sameScopes, validId, valueAt,
  type OAuth, type Profiles } from './transportPolicy';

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

export function verifyLogin(profile: OAuth, login: unknown) {
  const expected = { tool: profile.tool, args: profile.cli.login, challenge: profile.endpoint, reply: 'sealed_verification_code' };
  if (!isDeepStrictEqual(expected, login)) return refuse();
}

export function oauthProof(spec: Spec, scope: Scope, access: string, profiles: Profiles = installed) {
  const profile = oauthProfile(spec, access, profiles);
  if (!profile || scope.version !== spec.version || (scope.mode !== 'add' && scope.mode !== 'edit')) return refuse();
  const ops = spec.operations.filter(op => op.access.includes(access));
  const outputs = ops.filter(op => op.verb === 'read' || op.verb === 'mint').flatMap(op => op.fields);
  if (!scope.fields.length || scope.fields.some(m => !outputs.includes(m.field) ||
      /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(m.variable))) return refuse();
  const requests = Object.fromEntries(ops.filter(op => op.verb !== 'mint').map(op => [op.id,
    { method: 'GET', url: profile.cli.requests[op.verb] }]));
  const mint = ops.find(op => op.verb === 'mint' && scope.fields.some(m => op.fields.includes(m.field)));
  const issuance = mint && scope.mode === 'add' && profile.cli.issuance && profile.issuance
    ? { operation: mint.id, field: mint.fields[0], scopes: profile.issuance.scopes,
        url: profile.cli.issuance.url, body: profile.cli.issuance.body }
    : undefined;
  if (mint && !issuance) return refuse();
  return { profile, requests, issuance, wire: marked(spec, 'oauth-pkce') ? { hash: scope.hash } : undefined };
}

// Only a presentation label may come from the package's proposed request.
// The independent transport policy fixes the destination, keys, permissions
// and exact positions of the selected resource. Never forward the proposal.
export function issueRequest(policy: NonNullable<ReturnType<typeof oauthProof>['issuance']>,
  resource: string, proposal: unknown) {
  const payload = object(object(proposal).body);
  const fields = Object.entries(policy.body);
  if (!fields.some(([, rule]) => rule === '{resource}')) return refuse();
  const body = Object.fromEntries(fields.map(([key, rule]) => {
    if (rule === '{resource}') return [key, resource];
    if (rule !== '{label}') return [key, rule];
    const label = payload[key];
    if (typeof label !== 'string' || !label.trim() || label.length > 256 || /[{}\p{C}]/u.test(label)) return refuse();
    return [key, label];
  }));
  const request = { method: 'POST', url: policy.url, body } as const;
  return isDeepStrictEqual(request, proposal) ? request : refuse();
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
