/**
 * CAP-942: a `capy setup` form that the agent asks itself (the organization, asked before the Keep conversation opens,
 * which is bound to one org) carries each field's `ask`, so it is asked the same way as everywhere else.
 *
 * The folder questions are asked only in Keep, so the in-chat guidance
 * that told an agent how to ask them (CAP-940's `instructions` and `next`) is gone.
 */
import { withAsk, type ElicitationField } from '../ui/elicitation';
import type { Refusal } from './refusal';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** CAP-942: a refusal's form with each field's `ask`. */
export function withFormAsk(r: Refusal): Refusal {
  const elicitation = r.extra?.elicitation;
  if (!isRecord(elicitation) || elicitation.kind !== 'form' || !Array.isArray(elicitation.fields)) return r;
  return { ...r, extra: { ...r.extra, elicitation: { ...elicitation, fields: withAsk(elicitation.fields as readonly ElicitationField[]) } } };
}
