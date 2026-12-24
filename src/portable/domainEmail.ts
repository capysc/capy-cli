import type { Spec } from './definition';

const invalid = (): never => { throw Error('INVALID_VARIABLES'); };

// The agent identifies the inputs that use the selected domain. The destination
// variable's spelling and every other email input are irrelevant to that choice.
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
