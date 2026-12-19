import type { Spec } from './definition';

type Operation = Spec['operations'][number];
const prefix = 'runner:saved:';

// An API read can map a previously sealed application credential. It never
// exports that credential to a script, including during synthetic exercises.
export function savedFields(spec: Spec, op: Operation): readonly string[] {
  const ids = op.scopes.filter(scope => scope.startsWith(prefix)).map(scope => scope.slice(prefix.length));
  if (!ids.length) return [];
  if (op.verb !== 'read' || new Set(ids).size !== ids.length ||
      op.access.some(id => !spec.access.some(a => a.id === id && a.method === 'api' && a.auth === 'ambient')) ||
      ids.some(id => !op.fields.includes(id) ||
        !spec.fields.some(f => f.field === id && f.type === 'secret' && f.exposure === 'server') ||
        spec.operations.some(other => other.verb === 'mint' && other.fields.includes(id)))) {
    throw Error('INVALID_SAVED_FIELD');
  }
  return ids;
}

export function scriptFields(spec: Spec, op: Operation) {
  const saved = savedFields(spec, op);
  return op.fields.filter(id => !saved.includes(id));
}
