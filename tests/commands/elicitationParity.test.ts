/**
 * CAP-942: a form is asked the same way everywhere. A local agent's question tool, a chat card and plain chat all offer
 * the choices the CLI works out in `askOf`, and `capy help`, the AGENTS block and a setup form's `instructions` state
 * the same rules from the same sentences. This file fails when any of them drift apart.
 */
import { describe, expect, test } from 'bun:test';
import type { Refusal } from '../../src/commands/refusal';
import { setupForm, type SetupFormInput } from '../../src/commands/setupForm';
import { formInstructions, withSetupGuidance } from '../../src/commands/setupGuidance';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SETUP_COPY } from '../../src/core/setupCopy';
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
  setUpWithProject: { ...base, org, setUp: { offered: ['existing', 'import', 'skip'] }, gaps: { name: true, branch: true, isProtected: false }, inGit: true, askShare: true, suggestedName: 'web' },
  orgs: { ...base, orgChoices: [org, { id: 'org_2', name: 'Beta' }] },
  newProject: { ...base, org, gaps: { name: true, branch: true, isProtected: false }, inGit: true, askShare: true, suggestedName: 'web' },
  encrypt: { ...base, org, askEncrypt: { variables: 3, project: 'web', org: 'Acme', branch: 'development' } },
  protectedQuestion: { ...base, org, gaps: { name: false, branch: false, isProtected: true }, answers: { name: 'web', branch: 'prod' } },
  twoBranches: { ...base, org, existingProject: { id: 'p1', name: 'web' }, branchChoices: [{ name: 'dev', isProtected: false }, { name: 'prod', isProtected: true }] },
  projectsWithNew: { ...base, org, projects: [{ id: 'p1', name: 'web' }] },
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
    expect(formInstructions(setupForm(SETUP_FORMS.newProject!).fields)).toContain(ASK_RULES_TEXT);
    expect(readFileSync('docs/cli-reference.md', 'utf-8')).toContain(ASK_RULES.ask);
  });

  test('the rules say what spec 3l says, word for word (a change here is a spec change)', () => {
    expect(Object.values(ASK_RULES).join(' ')).toBe(ASK_RULES_TEXT);
    expect(ASK_RULES_TEXT).toBe(
      'A field with `options` is a choice: offer its `options` (the human picks a `label`, with its `description` under it, and you fill in its `value`), plus "Other" when it has `other: true`. '
      + 'A field without `options` is typed in: with a `default`, offer the `default` and "Other"; with no `default`, leave it out of the question tool and ask its `question` in chat, in the same reply as the other questions. '
      + 'When a field offers only one answer (one option, or a default), add "Cancel" too; never pick that answer for the human. '
      + 'On "Other", ask the field\'s `question` in chat and fill in what the human types, as typed; if your question tool adds its own free-text "Other", that is the "Other" choice, so never add a second. On "Cancel", stop. '
      + 'A field with more choices than your question tool holds (4, counting "Other" and "Cancel"), or one with a label or description your question tool can\'t show word for word, goes in chat instead: list every choice, its label then its description, and let the human answer there. Never shorten, reword, reorder or drop a choice. '
      + 'On a `capy setup` form each field also has `ask`, these rules already applied: ask it where `ask.in` says (`question_tool` or `chat`, and in chat when your question tool can\'t show it word for word) with exactly `ask.choices`, in order and word for word; a choice\'s `then` is "type_in_chat" for "Other" and "stop" for "Cancel"; `default: true` marks the default, which you may show as recommended but never pick.',
    );
  });

  test('no older, different rule is left beside them', () => {
    for (const text of [ELICITATION_HELP, AGENTS_BLOCK]) {
      expect(text).not.toContain('the `default` and "Cancel"');
      expect(text).not.toContain('add one more choice, "Other"');
      expect(text).not.toContain('a choice longer than your question tool holds');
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

  test('a lone option gets Cancel, after Other when there is one, and is never the default', () => {
    expect(askOf(choice(1)).choices).toEqual([{ label: 'L0', description: 'D0', value: 'v0' }, CANCEL_CHOICE]);
    expect(askOf(choice(1, true)).choices).toEqual([{ label: 'L0', description: 'D0', value: 'v0' }, OTHER_CHOICE, CANCEL_CHOICE]);
  });

  test('a typed field with a default is the default, Other and Cancel; with none, chat', () => {
    expect(askOf({ name: 'name', type: 'string', pattern: '.', default: 'web' })).toEqual({ in: 'question_tool', choices: [
      { label: 'web', description: 'The suggested answer.', value: 'web', default: true }, OTHER_CHOICE, CANCEL_CHOICE,
    ] });
    expect(askOf({ name: 'code', type: 'string', pattern: '.' })).toEqual({ in: 'chat', choices: [] });
  });

  test('without Other and Cancel, every question-tool field still has two choices', () => {
    for (const f of [choice(1), choice(1, true), choice(2), { name: 'n', type: 'string' as const, pattern: '.', default: 'x' }]) {
      expect(askOf(f).choices.filter((c) => c.then !== 'type_in_chat').length).toBeGreaterThanOrEqual(2);
    }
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
          f.options !== undefined ? f.options.map((o) => [o.value, o.label, o.description]) : f.default !== undefined ? [[f.default, f.default, f.defaultDescription ?? 'The suggested answer.']] : [],
        );
        // Every question-tool field fits a question tool: two to four choices.
        if (ask.in === 'question_tool') {
          expect(ask.choices.length).toBeGreaterThanOrEqual(2);
          expect(ask.choices.length).toBeLessThanOrEqual(QUESTION_TOOL_MAX_CHOICES);
        }
        // The instructions split a form the question tool can't hold in one call.
        if (e.fields.filter((x) => x.ask!.in === 'question_tool').length > 4) expect(e.instructions).toContain('in a second call straight after');
        // The instructions send a chat field to chat by name.
        if (ask.in === 'chat') expect(e.instructions).toContain(`\`${f.name}\``);
      }
    });
  }
});

describe('CAP-951: setup copy has one source, and everything has a description', () => {
  const MARK = '\u0001';
  // Strings as they are, and a function's fixed parts (its arguments filled with a marker), so built copy is checked too.
  const leaves = (value: unknown): string[] =>
    typeof value === 'string' ? [value]
      : typeof value === 'function' ? String((value as (...a: string[]) => string)(MARK, MARK, MARK, MARK)).split(MARK)
        : value !== null && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [];
  const COPY = [...new Set(leaves(SETUP_COPY).map((s) => s.trim()).filter((s) => s.length >= 8))];

  test('no setup string is written out anywhere but src/core/setupCopy.ts', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.generated.ts') && e.name !== 'generated.ts' ? [join(dir, e.name)] : []);
    const dupes: string[] = [];
    for (const file of files('src')) {
      if (file.endsWith(join('core', 'setupCopy.ts'))) continue;
      // Comments may name a choice; only code is copy. A trailing comment is cut only after code (`,` `;` `{` `)`).
      const source = readFileSync(file, 'utf-8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).map((l) => l.replace(/([,;{)])\s+\/\/ .*$/, '$1')).join('\n');
      for (const text of COPY) {
        const forms = [text, text.replace(/'/g, "\\'")];
        // A long string anywhere in code; a short one only as a whole string, so a common word can't match.
        const found = text.length >= 20
          ? forms.some((t) => source.includes(t))
          : forms.some((t) => source.includes(`'${t}'`) || source.includes(`"${t}"`) || source.includes(`\`${t}\``));
        if (found) dupes.push(`${file}: ${text}`);
      }
    }
    expect(dupes).toEqual([]);
  });

  test('every setup question and every choice has a description, and none repeats its label', () => {
    const problems: string[] = [];
    for (const [shape, input] of Object.entries(SETUP_FORMS)) {
      for (const f of guided(input).fields) {
        if (!f.description) problems.push(`${shape}.${f.name}: no description`);
        for (const c of f.ask!.choices) {
          if (!c.description) problems.push(`${shape}.${f.name}.${c.label}: no description`);
          else if (c.label.toLowerCase().includes(c.description.replace(/\.$/, '').toLowerCase())) problems.push(`${shape}.${f.name}.${c.label}: description repeats its label`);
          if (c.description === 'The suggested answer.') problems.push(`${shape}.${f.name}.${c.label}: generic default description`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test('CAP-958: question_tool_calls are the question-tool fields word for word, with real descriptions and unique labels', () => {
    const problems: string[] = [];
    for (const [shape, input] of Object.entries(SETUP_FORMS)) {
      const g = guided(input) as unknown as { fields: ElicitationField[]; question_tool_calls?: { fields: string[]; questions: { header: string; options: { label: string; description: string }[] }[] }[] };
      const byName = new Map(g.fields.map((f) => [f.name, f]));
      for (const call of g.question_tool_calls ?? []) {
        if (call.questions.length > 4) problems.push(`${shape}: ${call.questions.length} questions in one call`);
        if (call.fields.length !== call.questions.length) problems.push(`${shape}: fields and questions differ in length`);
        call.questions.forEach((q, i) => {
          const f = byName.get(call.fields[i]!)!;
          const want = f.ask!.choices.filter((c) => c.then !== 'type_in_chat').map((c) => c.label);
          if (JSON.stringify(q.options.map((o) => o.label)) !== JSON.stringify(want)) problems.push(`${shape}.${f.name}: options differ from ask`);
          if (q.options.length < 2) problems.push(`${shape}.${f.name}: fewer than 2 options`);
          if (q.options.some((o) => o.description.trim() === '')) problems.push(`${shape}.${f.name}: blank description`);
          if (new Set(q.options.map((o) => o.label)).size !== q.options.length) problems.push(`${shape}.${f.name}: duplicate labels`);
          if (q.header.length === 0 || q.header.length > 12) problems.push(`${shape}.${f.name}: header ${q.header}`);
        });
      }
    }
    expect(problems).toEqual([]);
  });
});
