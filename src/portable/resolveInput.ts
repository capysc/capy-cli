import { createHash } from 'node:crypto';
import { connectorRelease } from '../config/connectorRelease';
import type { InputRule } from './inputRules';
import { isolatedEvaluator } from './exercise';
import { refuse } from './transportPolicy';

type Resource = Readonly<{ id: string; label: string }>;
const safe = (v: unknown, limit: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= limit && !/[\p{C}]/u.test(v);

// The caller decides what may cross the boundary. The sandbox alone
// interprets the relationship between an input and its selection.
export async function resolveInput(rule: InputRule, resource: Resource) {
  const source = connectorRelease?.inputHandlers[rule.handler];
  if (!source || createHash('sha256').update(source).digest('hex') !== rule.handler) return refuse();
  const evaluate = await isolatedEvaluator(source);
  const input = { field: rule.field, resource };
  const prompt = evaluate(input);
  const { pattern, hint } = prompt;
  if (!safe(pattern, 1000) || !safe(hint, 1000) || Object.keys(prompt).length !== 2 ||
      !pattern.startsWith('^') || !pattern.endsWith('$')) return refuse();
  const validate = (value: string) => {
    if (!safe(value, 4096)) return;
    const result = evaluate({ ...input, value });
    if (result.valid === false && Object.keys(result).length === 1) return;
    if (result.valid !== true || Object.keys(result).length !== 2 || !safe(result.value, 4096)) return refuse();
    const repeated = evaluate({ ...input, value: result.value });
    if (repeated.valid !== true || repeated.value !== result.value) return refuse();
    return result.value;
  };
  return { pattern, hint, validate } as const;
}
