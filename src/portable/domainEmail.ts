import { installed, candidate } from './transportPolicy';
import type { Spec } from './definition';

const invalid = (): never => { throw Error('INVALID_VARIABLES'); };

const prefix = 'runner:email-domain:';

// Only narrow existing email inputs. A scope cannot create a mapping, expose
// another resource type or supply a pattern for the agent or Keep to execute.
export function declaredDomainFields(spec: Spec): readonly string[] {
  const names = spec.operations.flatMap(op => op.scopes
    .filter(scope => scope === 'runner:email-domain' || scope.startsWith(prefix))
    .map(scope => {
      const field = scope.slice(prefix.length);
      if (op.verb !== 'read' || op.resource !== 'domain' || !op.fields.includes(field) ||
          !spec.fields.some(f => f.field === field && f.type === 'email' && f.exposure === 'server') ||
          op.access.some(id => !spec.access.some(a => a.id === id && a.method === 'api') ||
            !spec.operations.some(o => o.verb === 'discover' && o.access.includes(id) && o.resource === 'domain')))
        return invalid();
      return field;
    }));
  if (names.length && (spec.operations.some(op => op.verb === 'discover' && op.resource !== 'domain') ||
      spec.operations.some(op => op.verb === 'read' && op.fields.some(field =>
        names.includes(field) && !op.scopes.includes(prefix + field))))) return invalid();
  return [...new Set(names)];
}

// Legacy releases can still be narrowed by --email-domain. The flag cannot
// turn off a package constraint, even when only a subset is mapped.
export function domainFields(spec: Spec, mappings: readonly Readonly<{ field: string }>[],
  flags: readonly string[] = []): readonly string[] {
  checkDomainFields(spec, mappings, flags);
  const declared = declaredDomainFields(spec).filter(name => mappings.some(m => m.field === name));
  const approved = spec.access.some(access => {
    const profile = candidate(spec, access.id, installed);
    return profile?.protocol === 'oauth-pkce' && profile.emailDomain;
  });
  const required = approved ? spec.fields.filter(field =>
    field.type === 'email' && mappings.some(m => m.field === field.field)).map(field => field.field) : [];
  checkDomainFields(spec, mappings, required);
  return [...new Set([...declared, ...required, ...flags])];
}

export function checkDomainFields(spec: Pick<Spec, 'operations' | 'fields'>, mappings: readonly Readonly<{ field: string }>[],
  names: readonly string[] = []) {
  if (!names.length) return;
  const sources = spec.operations.filter(op => op.verb === 'discover');
  if (!sources.length || sources.some(op => op.resource !== 'domain') || new Set(names).size !== names.length ||
      names.some(name => !mappings.some(m => m.field === name) ||
        !spec.fields.some(f => f.field === name && f.type === 'email'))) invalid();
}

export function selectedEmailDomain(field: string, names: readonly string[] | undefined, selected: string) {
  return names?.includes(field) ? selected : undefined;
}

export function emailRule(domain?: string) {
  if (domain === undefined) return { pattern: '^[^@\\s]{1,64}@[^@\\s]{1,189}$' };
  if (domain.length > 189 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)) return invalid();
  const literal = domain.toLowerCase().replace(/\./g, '\\.').replace(/[a-z]/g, c => '[' + c + c.toUpperCase() + ']');
  return {
    pattern: '^(?=[^@\\s]{1,64}@)[a-zA-Z0-9_+-]+(?:\\.[a-zA-Z0-9_+-]+)*@' + literal + '$',
    hint: 'Use an address ending in @' + domain + ' to match the selected domain.',
  };
}

export function checkedEmail(value: string, domain?: string) {
  if (!new RegExp(emailRule(domain).pattern, 'u').test(value)) return invalid();
  return domain === undefined ? value : value.slice(0, value.indexOf('@') + 1) + domain;
}
