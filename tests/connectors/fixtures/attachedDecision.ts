// Local proof only. The normal Add command owns its stdin for protected values.
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ConversationRun } from '../../../src/conversation/engine';
import { formValues } from '../../../src/conversation/protocol';

type Boundary = Pick<ConversationRun, 'state' | 'nextNumber'>;
type Option = Readonly<{ value: string; label: string }>;
type Input = Readonly<{ step: string; field: 'price_id'; options: readonly Option[] }>;

export function openDecision(flow: Boundary, input: Input, until: number) {
  const { id, endsAt, pending } = flow.state;
  if (pending || !Number.isFinite(until) || !Number.isFinite(Date.parse(endsAt))) throw Error('Unavailable');
  const sequence = flow.nextNumber;
  const deadline = Math.min(until, Date.parse(endsAt));
  const turn = randomUUID();
  const status = { flow: id, step: input.step, field: input.field, turn, deadline } as const;
  const current = () => flow.state.id === id && flow.state.pending === null &&
    flow.nextNumber === sequence && Date.now() < deadline;
  const parse = (line: string) => {
    if (!current() || line.length > 512) return null;
    try {
      const frame: unknown = JSON.parse(line);
      if (!frame || typeof frame !== 'object' || !('turn' in frame) || frame.turn !== turn ||
          Object.keys(frame).length !== 2 || !('values' in frame) ||
          !frame.values || typeof frame.values !== 'object' || Array.isArray(frame.values)) return null;
      const field = { name: input.field, type: 'string', pattern: '^$', options: input.options } as const;
      const answer = formValues([field], { v: 1, turn, values: frame.values as Record<string, string> });
      return answer[input.field] ?? null;
    } catch {
      return null;
    }
  };
  return { status, current, parse } as const;
}

// The caller owns one decision. Yield to Keep before asking a human, so the two
// paths can never race to answer a pending C1 question.
export async function attachedAnswer(decision: ReturnType<typeof openDecision>) {
  if (!decision.current()) return null;
  const lines = createInterface({ input: process.stdin, terminal: false });
  const timer = setTimeout(() => lines.close(), Math.max(0, decision.status.deadline - Date.now()));
  try {
    console.log(JSON.stringify(decision.status));
    for await (const line of lines) {
      if (!decision.current() || line === 'defer') return null;
      if (line === 'status') {
        console.log(JSON.stringify(decision.status));
        continue;
      }
      const value = decision.parse(line);
      if (value !== null) return value;
      console.log('Rejected');
    }
    return null;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}
