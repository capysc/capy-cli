/**
 * CAP-940: every `capy setup` stop says how to ask its form and what is still to come, so an agent with no context
 * asks a form's questions together, puts a long list in chat, runs the rerun at once and never stops to ask whether to
 * go on. The folder question keeps the agent's intent on its rerun, so the next run starts the pairing.
 */
import { describe, expect, test } from 'bun:test';
import type { Refusal } from '../../src/commands/refusal';
import { setupForm } from '../../src/commands/setupForm';
import { formInstructions, questionToolCalls, SETUP_STEP, setupNext, withSetupGuidance } from '../../src/commands/setupGuidance';
import { askOf } from '../../src/ui/elicitation';
import { ERROR_CODES } from '../../src/types/index';

const INTENT = { title: 'Set up Capy for the web app', description: 'Encrypt its .env.' } as const;
const refusalOf = (code: string, elicitation: unknown): Refusal => ({ code, message: 'm', exitCode: 3, extra: { elicitation } });

const folderForm = setupForm({
  folderChoices: { here: '/repo', subfolders: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, marker: '.env' })) },
  answers: {},
  variables: 0,
});

const projectForm = setupForm({
  org: { id: 'org_1', name: 'Acme' },
  gaps: { name: true, branch: true, isProtected: false },
  answers: {},
  variables: 3,
  folder: '/repo',
  inGit: true,
  askShare: true,
  suggestedName: 'web',
});

describe('formInstructions', () => {
  test('a form of several fields is asked all together, then rerun at once', () => {
    const text = formInstructions(projectForm.fields);
    expect(projectForm.fields.length).toBeGreaterThan(1);
    expect(text).toContain(`ask all ${projectForm.fields.length} questions`);
    expect(text).toContain('Never ask one, wait for its answer, then ask the next.');
    expect(text).toContain('run `answer.rerun` at once');
    expect(text).toContain('Never answer for the human.');
  });

  test('a choice longer than a question tool holds goes in chat as text, every one of it', () => {
    const text = formInstructions(folderForm.fields);
    expect(text).toContain('Then ask its question.');
    expect(text).toContain('`folder` has 7 choices, more than a question tool holds');
    expect(text).toContain('Never drop one.');
  });

  test('CAP-943: more questions than one call of a question tool holds go in a second call', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, type: 'string' as const, options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }] }));
    expect(formInstructions(six)).toContain('ask the first 4 in one call and the rest in a second call straight after');
    expect(formInstructions(six.slice(0, 4))).not.toContain('questions per call');
  });

  test('a typed field with no default is asked in chat', () => {
    expect(formInstructions([{ name: 'code', type: 'string', pattern: '.' }])).toContain('`code` is typed in: ask it in chat');
  });
});

describe('questionToolCalls (CAP-958)', () => {
  test('the question-tool fields, ready to pass as is, in calls of at most 4, with the same choices as `ask` minus our "Other"', () => {
    const calls = questionToolCalls(projectForm.fields, projectForm.question);
    const asked = projectForm.fields.filter((f) => askOf(f).in === 'question_tool');
    expect(calls.flatMap((c) => c.questions).length).toBe(asked.length);
    for (const call of calls) expect(call.questions.length).toBeLessThanOrEqual(4);
    expect(calls.flatMap((c) => c.fields)).toEqual(asked.map((f) => f.name));
    calls.flatMap((c) => c.questions).forEach((q, i) => {
      const f = asked[i]!;
      expect(q.question).toBe(f.description === undefined ? f.question! : `${f.question} ${f.description}`);
      expect(q.header.length).toBeLessThanOrEqual(12);
      expect(q.multiSelect).toBe(false);
      expect(q.options.map((o) => o.label)).toEqual(askOf(f).choices.filter((c) => c.then !== 'type_in_chat').map((c) => c.label));
      expect(q.options.length).toBeGreaterThanOrEqual(2);
    });
    expect(formInstructions(projectForm.fields)).toContain('`question_tool_calls` holds the question-tool questions ready to use');
    expect(formInstructions(projectForm.fields)).toContain('so ask that question again with its choices');
  });

  test('six question-tool fields go in one call of 4, then one of 2, in field order', () => {
    const six = ['choice', 'discover', 'deployments', 'name', 'branch', 'share'].map((name) => ({ name, type: 'string' as const, question: `${name}?`, options: [{ value: 'x', label: 'X', description: 'x.' }, { value: 'y', label: 'Y', description: 'y.' }] }));
    const calls = questionToolCalls(six, 'Form?');
    expect(calls.map((c) => c.fields)).toEqual([['choice', 'discover', 'deployments', 'name'], ['branch', 'share']]);
  });

  test('a field with no header in the copy, a blank description or two labels alike is left to its `ask`', () => {
    const odd = [
      { name: 'service_id', type: 'string' as const, question: 'Q?', options: [{ value: 'a', label: 'A', description: 'a' }, { value: 'b', label: 'B', description: 'b' }] },
      { name: 'org', type: 'string' as const, question: 'Q?', options: [{ value: '1', label: 'Acme', description: 'x' }, { value: '2', label: 'Acme', description: 'y' }] },
      { name: 'project', type: 'string' as const, question: 'Q?', options: [{ value: '1', label: 'web', description: '' }, { value: '2', label: 'api', description: 'y' }] },
    ];
    expect(questionToolCalls(odd, 'Form?')).toEqual([]);
  });

  test('the wrap-up shows the summary as given and leaves the AGENTS block for later', () => {
    expect(SETUP_STEP.done).toContain('write its `summary_display` in your reply exactly as given');
    expect(SETUP_STEP.done).toContain('read it before you run another Capy command, not now');
    expect(SETUP_STEP.done).toContain('when it has `git`, follow its `instructions`');
  });

  test('a field that goes to chat is not in them, and a form with none has no calls or sentence', () => {
    expect(questionToolCalls(folderForm.fields, folderForm.question)).toEqual([]);
    expect(formInstructions(folderForm.fields)).not.toContain('question_tool_calls');
    const guided = withSetupGuidance(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, projectForm), 'capy').extra!.elicitation as Record<string, unknown>;
    expect(guided.question_tool_calls).toEqual(questionToolCalls(projectForm.fields, projectForm.question));
    const folder = withSetupGuidance(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, folderForm), 'capy').extra!.elicitation as Record<string, unknown>;
    expect(folder.question_tool_calls).toBeUndefined();
  });
});

describe('setupNext', () => {
  test('the folder question names everything still to come', () => {
    expect(setupNext(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, folderForm))).toEqual([SETUP_STEP.pairing, SETUP_STEP.org, SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done]);
  });

  test('a link is followed by the code, then the two forms, then the finished setup', () => {
    for (const code of [ERROR_CODES.PAIR_APPROVAL_PENDING, ERROR_CODES.PAIR_STILL_WAITING, ERROR_CODES.PAIR_LINK_RENEWED]) {
      expect(setupNext(refusalOf(code, { kind: 'link' }))).toEqual([SETUP_STEP.code, SETUP_STEP.org, SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done]);
    }
    expect(setupNext(refusalOf(ERROR_CODES.PAIR_CODE_REQUIRED, { kind: 'form' }))).toEqual([SETUP_STEP.org, SETUP_STEP.setUp, SETUP_STEP.project, SETUP_STEP.done]);
  });

  test('the Set up step is followed by the project questions; they are the last', () => {
    expect(setupNext(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, { kind: 'form', details: { step: 'set_up' } }))).toEqual([SETUP_STEP.project, SETUP_STEP.done]);
    // CAP-941: with the new project's questions in the Set up form, only linking another project asks more.
    expect(setupNext(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, { kind: 'form', details: { step: 'set_up', new_project_fields: ['name', 'branch'] } }))).toEqual([SETUP_STEP.linkProject, SETUP_STEP.done]);
    expect(setupNext(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, projectForm))).toEqual([SETUP_STEP.done]);
  });

  test('an expired pairing starts again on the human\'s yes, so pairing is ahead again', () => {
    expect(setupNext(refusalOf(ERROR_CODES.PAIR_EXPIRED, { kind: 'confirm' }))?.[0]).toBe(SETUP_STEP.pairing);
  });

  test('a stop that is not one of setup\'s own has no next', () => {
    expect(setupNext(refusalOf(ERROR_CODES.AUTH_FAILED, { kind: 'confirm' }))).toBeUndefined();
  });
});

describe('withSetupGuidance', () => {
  test('the folder question keeps the agent\'s intent on its rerun', () => {
    const guided = withSetupGuidance(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, { ...folderForm, answer: { rerun: 'capy setup --folder <folder> --json' } }), 'capy', INTENT);
    const e = guided.extra?.elicitation as { answer: { rerun: string }; instructions: string; next: readonly string[] };
    expect(e.answer.rerun).toBe("capy setup --title 'Set up Capy for the web app' --description 'Encrypt its .env.' --folder <folder> --json");
    expect(e.instructions).toBe(formInstructions(folderForm.fields));
    expect(e.next[0]).toBe(SETUP_STEP.pairing);
  });

  test('a later form gets no intent (no pairing follows), and a link keeps its own instructions', () => {
    const project = withSetupGuidance(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, { ...projectForm, answer: { rerun: 'capy setup --name <name> --json' } }), 'capy', INTENT);
    expect((project.extra?.elicitation as { answer: { rerun: string } }).answer.rerun).toBe('capy setup --name <name> --json');
    const link = withSetupGuidance(refusalOf(ERROR_CODES.PAIR_APPROVAL_PENDING, { kind: 'link', instructions: 'own', answer: { wait: 'capy setup --json' } }), 'capy', INTENT);
    const e = link.extra?.elicitation as { instructions: string; next: readonly string[] };
    expect(e.instructions).toBe('own');
    expect(e.next[0]).toBe(SETUP_STEP.code);
  });

  test('a refusal with no elicitation is left as it is', () => {
    const plain: Refusal = { code: ERROR_CODES.SERVICE_ERROR, message: 'x', exitCode: 1 };
    expect(withSetupGuidance(plain, 'capy', INTENT)).toBe(plain);
  });
});
