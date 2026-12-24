import type { Spec } from './definition';
import type { OAuth } from './transportPolicy';

export type InputRule = Readonly<{ field: string; type: string; scope: string; handler: string }>;
export function validInputs(rules: readonly InputRule[], types: readonly string[]) {
  return Array.isArray(rules) && rules.length <= 64 && rules.every(r =>
    r && Object.keys(r).length === 4 && typeof r.field === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(r.field) && r.type === 'email' && types.includes(r.type) &&
    typeof r.scope === 'string' && r.scope.length <= 128 &&
    /^[a-zA-Z0-9._:-]+\{field\}[a-zA-Z0-9._:-]*$/.test(r.scope) &&
    typeof r.handler === 'string' && /^[a-f0-9]{64}$/.test(r.handler)) &&
    new Set(rules.map(r => r.field)).size === rules.length;
}

export function matchesReadScopes(spec: Spec, read: Spec['operations'][number], profile: OAuth) {
  if (!validInputs(profile.inputs, profile.types)) return false;
  if (profile.inputs.some(rule => !read.fields.includes(rule.field) ||
      !spec.fields.some(f => f.field === rule.field && f.type === rule.type))) return false;
  const explicit = spec.operations.some(op => op.verb === 'discover' && op.scopes.includes('runner:' + profile.protocol));
  const required = explicit ? spec.fields.filter(f => read.fields.includes(f.field)).flatMap(f =>
    profile.inputs.filter(rule => rule.field === f.field && rule.type === f.type).map(rule => rule.scope.replace('{field}', f.field))) : [];
  const expected = [...profile.read, ...required];
  return new Set(expected).size === expected.length && new Set(read.scopes).size === read.scopes.length &&
    read.scopes.length === expected.length && expected.every(s => read.scopes.includes(s));
}
