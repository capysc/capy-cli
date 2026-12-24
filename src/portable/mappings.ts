// The same request bounds apply before plan expansion and at execution.
export function mappings(mode: 'add' | 'edit', pairs: readonly string[]): readonly Readonly<{ field: string; variable: string }>[] {
  const fields = pairs.map((pair) => {
    const [field, variable, ...extra] = pair.split('=');
    if (extra.length || !field || !variable || !/^[A-Z][A-Z0-9_]{0,127}$/.test(variable))
      throw new Error('INVALID_VARIABLES');
    return { field, variable };
  });
  if (
    !['add', 'edit'].includes(mode) ||
    !fields.length ||
    fields.length > (mode === 'edit' ? 1 : 12) ||
    new Set(fields.map((f) => f.variable)).size !== fields.length ||
    new Set(fields.map((f) => f.field)).size !== fields.length
  )
    throw new Error('INVALID_VARIABLES');
  return fields;
}
