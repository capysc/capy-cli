import { createHash } from 'node:crypto';
import { connectorRelease } from '../config/connectorRelease';
import type { Spec } from './definition';
import { isolatedEvaluator } from './exercise';
import { installed, refuse } from './transportPolicy';
import { oauthProfile } from './oauthCapability';
import { validPublicInput } from './publicInputs';

type Resource = Readonly<{ id: string; label: string }>;
type Field = Spec['fields'][number];
const safe = (v: unknown, limit: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= limit && !/[\p{C}]/u.test(v);

// Independent host limits. No connector can choose which values are public.
const plain = (v: unknown): v is string => safe(v, 254) && validPublicInput('email', v);
const ordinary = { constrained: false, pattern: '^[^@\\s]+@[^@\\s]+$', hint: undefined,
  validate: (v: string) => plain(v) ? v : undefined } as const;

export async function resolveInput(spec: Spec, field: Field, selected: Readonly<{ value: string; label: string }>,
  access: string | undefined) {
  const route = spec.access.find(a => a.id === access);
  if (!route || field.type !== 'email' || !spec.fields.includes(field)) return refuse();
  if (route.auth !== 'tool_login') return ordinary;
  const policy = oauthProfile(spec, route.id, installed);
  if (policy?.protocol !== 'oauth-pkce') return refuse();
  const rule = policy.inputs.find(r => r.field === field.field && r.type === field.type);
  if (!rule) return ordinary;
  const source = connectorRelease?.inputHandlers[rule.handler];
  if (!source || createHash('sha256').update(source).digest('hex') !== rule.handler) return refuse();
  return evaluateInput(source, field.field, { id: selected.value, label: selected.label });
}

async function evaluateInput(source: string, field: string, resource: Resource) {
  const evaluate = await isolatedEvaluator(source);
  const input = { field, resource };
  const prompt = evaluate(input);
  const { pattern, hint } = prompt;
  if (!safe(pattern, 1000) || !safe(hint, 200) || Object.keys(prompt).length !== 2 ||
      !pattern.startsWith('^') || !pattern.endsWith('$')) return refuse();
  const validate = (value: string) => {
    if (!plain(value)) return;
    const result = evaluate({ ...input, value });
    if (result.valid === false && Object.keys(result).length === 1) return;
    if (result.valid !== true || Object.keys(result).length !== 2 || !plain(result.value)) return refuse();
    const repeated = evaluate({ ...input, value: result.value });
    if (repeated.valid !== true || repeated.value !== result.value) return refuse();
    return result.value;
  };
  return { constrained: true, pattern, hint, validate } as const;
}
