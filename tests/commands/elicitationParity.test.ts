/**
 * CAP-942: a form is asked the same way everywhere. A local agent's question tool, a chat card and plain chat all offer
 * the choices the CLI works out in `askOf`, and `capy help`, the AGENTS block and a setup form's `instructions` state
 * the same rules from the same sentences. This file fails when any of them drift apart.
 */
import { describe, expect, test } from 'bun:test';
import type { Refusal } from '../../src/commands/refusal';
import { setupForm, type SetupFormInput } from '../../src/commands/setupForm';
import { formInstructions, withSetupGuidance } from '../../src/commands/setupGuidance';
import { AGENTS_BLOCK } from '../../src/core/agentsBlockPlan';
import { ERROR_CODES } from '../../src/types/index';
import {
  ASK_RULES,
  ASK_RULES_TEXT,
  askOf,
  CANCEL_CHOICE,
  ELICITATION_HELP,
  type ElicitationField,
  OTHER_CHOICE,
  QUESTION_TOOL_MAX_CHOICES,
} from '../../src/ui/elicitation';

const base = { answers: {}, variables: 3, folder: '/repo' } as const;
const org = { id: 'org_1', name: 'Acme' };
const SETUP_FORMS: Readonly<Record<string, SetupFormInput>> = {
  folderShort: { ...base, folderChoices: { here: '/repo', subfolders: [{ name: 'api', marker: '.env' }, { name: 'web', marker: 'package.json' }] } },
  folderLong: { ...base, folderChoices: { here: '/repo', subfolders: ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, marker: '.env' })) } },
  setUp: { ...base, org, setUp: { offered: ['existing', 'import', 'skip'] } },
  orgs: { ...base, orgChoices: [org, { id: 'org_2', name: 'Beta' }] },
  newProject: { ...base, org, gaps: { name: true, branch: true, isProtected: false }, inGit: true, askShare: true, suggestedName: 'web' },
  importOneProject: { ...base, org, projects: [{ id: 'p1', name: 'web' }], existingOnly: true },
  oneBranch: { ...base, org, existingProject: { id: 'p1', name: 'web' }, branchChoices: [{ name: 'development', isProtected: false }] },
};
const guided = (input: SetupFormInput) => {
  const r: Refusal = { code: ERROR_CODES.INIT_INPUT_REQUIRED, message: 'm', exitCode: 3, extra: { elicitation: { ...setupForm(input), answer: { rerun: 'capy setup --json' } } } };
  return (withSetupGuidance(r, 'capy').extra?.elicitation) as { fields: ElicitationField[]; instructions: string };
};

describe('the rules are stated once', () => {
  test('capy help, the AGENTS block and setup instructions use the shared sentences', () => {
    expect(ELICITATION_HELP).toContain(ASK_RULES_TEXT);
    expect(AGENTS_BLOCK).toContain(ASK_RULES_TEXT);
    const text = formInstructions(setupForm(SETUP_FORMS.newProject!).fields);
    expect(text).toContain(ASK_RULES.ask);
    expect(text).toContain(ASK_RULES.other);
  });

  test('no older, different rule is left beside them', () => {
    for (const text of [ELICITATION_HELP, AGENTS_BLOCK]) {
      expect(text).not.toContain('the `default` and "Cancel"');
      expect(text).not.toContain('add one more choice, "Other"');
      expect(text.split(ASK_RULES.typed).length).toBe(2);
    }
  });
});

describe('askOf', () => {
  const choice = (n: number, other = false): ElicitationField => ({
    name: 'f', type: 'string', pattern: '.', options: Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `L${i}`, description: `D${i}` })), ...(other ? { other: true } : {}),
  });

  test('options keep their label, description and value; Other comes last', () => {
    expect(askOf(choice(2, true))).toEqual({ in: 'question_tool', choices: [
      { label: 'L0', description: 'D0', value: 'v0' }, { label: 'L1', description: 'D1', value: 'v1' }, OTHER_CHOICE,
    ] });
  });

  test('a lone option gets Cancel and is never the default', () => {
    expect(askOf(choice(1)).choices).toEqual([{ label: 'L0', description: 'D0', value: 'v0' }, CANCEL_CHOICE]);
  });

  test('a typed field with a default is the default and Other; with none, chat', () => {
    expect(askOf({ name: 'name', type: 'string', pattern: '.', default: 'web' })).toEqual({ in: 'question_tool', choices: [
      { label: 'web', description: 'The suggested answer.', value: 'web', default: true }, OTHER_CHOICE,
    ] });
    expect(askOf({ name: 'code', type: 'string', pattern: '.' })).toEqual({ in: 'chat', choices: [] });
  });

  test('more than a question tool holds goes to chat with every choice', () => {
    const ask = askOf(choice(QUESTION_TOOL_MAX_CHOICES, true));
    expect(ask.in).toBe('chat');
    expect(ask.choices).toHaveLength(QUESTION_TOOL_MAX_CHOICES + 1);
  });
});

describe('every setup form carries its ask', () => {
  for (const [name, input] of Object.entries(SETUP_FORMS)) {
    test(name, () => {
      const e = guided(input);
      const raw = setupForm(input).fields;
      expect(e.fields.map((f) => f.ask)).toEqual(raw.map(askOf));
      for (const f of e.fields) {
        const ask = f.ask!;
        // Nothing dropped, reworded or reordered.
        const answers = ask.choices.filter((c) => c.then === undefined);
        expect(answers.map((c) => [c.value, c.label, c.description])).toEqual(
          f.options !== undefined ? f.options.map((o) => [o.value, o.label, o.description]) : f.default !== undefined ? [[f.default, f.default, 'The suggested answer.']] : [],
        );
        // Every question-tool field fits a question tool: two to four choices.
        if (ask.in === 'question_tool') {
          expect(ask.choices.length).toBeGreaterThanOrEqual(2);
          expect(ask.choices.length).toBeLessThanOrEqual(QUESTION_TOOL_MAX_CHOICES);
        }
        // The instructions send a chat field to chat by name.
        if (ask.in === 'chat') expect(e.instructions).toContain(`\`${f.name}\``);
      }
    });
  }
});
