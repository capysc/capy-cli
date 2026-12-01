/**
 * CAP-940: every `capy setup` stop says how to ask its form and what is still to come, so an agent with no context
 * asks a form's questions together, puts a long list in chat, runs the rerun at once and never stops to ask whether to
 * go on. The folder question keeps the agent's intent on its rerun, so the next run starts the pairing.
 */
import { describe, expect, test } from 'bun:test';
import { refuse, type Refusal } from '../../src/commands/refusal';
import { setupForm } from '../../src/commands/setupForm';
import { formInstructions, SETUP_STEP, setupNext, withSetupGuidance } from '../../src/commands/setupGuidance';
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
  test('CAP-978: a one-option field with no Other is decided: shown as chosen, filled in, and not counted as a question', () => {
    const text = formInstructions([
      { name: 'choice', type: 'string', pattern: '^(existing)$', default: 'existing', options: [{ value: 'existing', label: 'Create a new Capy project from the existing .env file' }] },
      { name: 'discover', type: 'string', pattern: '^(yes|no)$', default: 'yes', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
      { name: 'deployments', type: 'string', pattern: '^(yes|no)$', default: 'yes', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
    ]);
    expect(text).toContain('`choice` has one answer, "Create a new Capy project from the existing .env file": show it as chosen, do not ask it, and fill in `existing`.');
    expect(text).toContain('Then ask all 2 questions (`discover`, `deployments`) together');
  });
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

describe('the wrap-up (CAP-958)', () => {
  test('the wrap-up shows the summary as given and leaves the AGENTS block for later', () => {
    expect(SETUP_STEP.done).toContain('write the `summary_display` it returns in your reply exactly as given');
    // CAP-971: discovery is the agent's, done before the summary.
    expect(SETUP_STEP.done).toContain('When it has `discover`, do that discovery now');
    expect(SETUP_STEP.done).toContain('read it before you run another Capy command, not now');
    expect(SETUP_STEP.done).toContain('when it has `git`, follow its `instructions`');
  });

});

describe('the size of a setup stop (CAP-959)', () => {
  // An agent's shell tool cuts the middle out of a long output (a common one at about 10,000 characters). The biggest
  // stop, the Set up form with the new project's questions, is printed on one line and must fit under it.
  test('the Set up form with every question, printed as the refusal prints it, stays under 9,500 characters', () => {
    const setUp = setupForm({
      org: { id: 'e321771b-2ee7-46b7-b67f-b2c10cbe0b43', name: 'Acme Corporation' },
      setUp: { offered: ['existing', 'import', 'skip'], newProject: { gaps: { name: true, branch: true, isProtected: false }, suggestedName: 'payments-api' } },
      answers: { folder: 'services/payments-api' },
      variables: 35,
      folder: '/home/someone/work/acme/monorepo/services/payments-api',
      inGit: true,
      askShare: true,
    });
    const r = withSetupGuidance(refusalOf(ERROR_CODES.INIT_INPUT_REQUIRED, { ...setUp, answer: { rerun: 'capy setup --folder services/payments-api --json' } }), 'capy', INTENT);
    // Printed by the real refusal, so putting the indentation back fails here too.
    const logged: string[] = [];
    const log = console.log; const exit = process.exit;
    console.log = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
    process.exit = ((() => { throw new Error('exit'); }) as unknown) as typeof process.exit;
    try { refuse(true, r); } catch { /* the stubbed exit */ } finally { console.log = log; process.exit = exit; }
    const printed = logged.join('\n');
    expect(JSON.parse(printed).code).toBe(ERROR_CODES.INIT_INPUT_REQUIRED);
    // 9,500 leaves room under the 10,000 cut; a failure means: trim the copy, don't raise the limit.
    expect(printed.length).toBeLessThan(9500);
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
