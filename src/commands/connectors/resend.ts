import { isDeepStrictEqual } from 'node:util';
import type { Spec } from '../../portable/definition';

type Row = Readonly<Record<string, unknown>>;
const service = 'resend';
const host = 'api.resend.com';
const scope = ['api-keys:create:sending_access'] as const;

// The sole supported credential replacement. A package, even one with the
// same field and scope strings, cannot choose the issuer or the POST body.
function supportsReplacement(spec: Spec, access: string, fields: readonly string[]) {
  const operations = spec.operations.filter(op => op.access.includes(access) && op.verb === 'mint');
  const issue = operations[0];
  return spec.service === service && spec.hosts.includes(host) &&
    spec.access.some(a => a.id === access && a.method === 'api' && a.auth === 'tool_login' && a.tool === 'oauth-pkce') &&
    isDeepStrictEqual(fields, ['sending']) && operations.length === 1 && issue.id === 'issue' &&
    issue.resource === 'domain' && isDeepStrictEqual(issue.fields, fields) && isDeepStrictEqual(issue.scopes, scope);
}

function permitsReplacement(spec: Spec, access: string, fields: readonly string[], policy: Row) {
  const body = policy.body;
  return supportsReplacement(spec, access, fields) &&
    policy.url === 'https://' + host + '/api-keys' && policy.operation === 'issue' && policy.field === 'sending' &&
    isDeepStrictEqual(policy.scopes, scope) && !!body && typeof body === 'object' &&
    'name' in body && typeof body.name === 'string' &&
    isDeepStrictEqual(body, {name:body.name, permission:'sending_access', domain_id:'{resource}'});
}

// Display only. An account ID must already have been verified against the
// signed claim paths agreed by both the grant and the approved connector.
function accountLabel(claims: Row, account: string) {
  const team = claims.team;
  const nested = team && typeof team === 'object' && 'id' in team && team.id === account && 'name' in team
    ? team.name : undefined;
  const label = nested ?? (claims.team_id === account ? claims.team_name : undefined)
    ?? (claims.teamId === account ? claims.teamName : undefined);
  return typeof label === 'string' ? label : undefined;
}

export const resendOAuth = { service, supportsReplacement, permitsReplacement, accountLabel, issuer:'https://' + host } as const;
