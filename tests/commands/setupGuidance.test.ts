/**
 * The only setup form an agent asks itself is the organization, before the Keep conversation opens;
 * it carries each field's `ask`. The in-chat guidance for the folder questions (CAP-940) is gone with the chat path.
 */
import { describe, expect, test } from 'bun:test';
import type { Refusal } from '../../src/commands/refusal';
import { withFormAsk } from '../../src/commands/setupGuidance';
import { askOf, type ElicitationField } from '../../src/ui/elicitation';
import { ERROR_CODES } from '../../src/types/index';

const orgField: ElicitationField = { name: 'org', type: 'string', pattern: '^.+$', options: [{ value: 'a', label: 'Acme' }, { value: 'b', label: 'Bolt' }] };

describe('withFormAsk', () => {
  test('a form gets each field\'s ask, and nothing else changes', () => {
    const r: Refusal = { code: ERROR_CODES.INIT_INPUT_REQUIRED, message: 'm', exitCode: 3, extra: { elicitation: { kind: 'form', question: 'Which org?', fields: [orgField], answer: { rerun: 'capy setup --json' } } } };
    const asked = withFormAsk(r);
    const e = asked.extra?.elicitation as { fields: ElicitationField[]; answer: unknown; instructions?: unknown; next?: unknown };
    expect(e.fields.map((f) => f.ask)).toEqual([askOf(orgField)]);
    expect(e.answer).toEqual({ rerun: 'capy setup --json' });
    expect(e.instructions).toBeUndefined();
    expect(e.next).toBeUndefined();
  });

  test('a link or a refusal with no elicitation is left as it is', () => {
    const link: Refusal = { code: ERROR_CODES.PAIR_APPROVAL_PENDING, message: 'm', exitCode: 3, extra: { elicitation: { kind: 'link', instructions: 'own', answer: { wait: 'capy setup --json' } } } };
    expect(withFormAsk(link)).toBe(link);
    const plain: Refusal = { code: ERROR_CODES.SERVICE_ERROR, message: 'x', exitCode: 1 };
    expect(withFormAsk(plain)).toBe(plain);
  });
});
