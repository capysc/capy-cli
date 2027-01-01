/**
 * The one form bare `capy` hands the agent when it sets up a folder and questions are left (`INIT_INPUT_REQUIRED`).
 *
 * It asks only what is still unanswered, in this order: organization, project, then (for a new project) name, first
 * branch and protection. The name, branch and protection fields use the field names, wording, defaults and rules of
 * `capy project create`. `answer.rerun` is the exact command with the typed answers repeated and a `<placeholder>`
 * where an answer goes.
 */
import type { ElicitationField, ElicitationForm } from '../ui/elicitation';
import { SETUP_SHARING_QUESTION, SHARE_CHOICE, THIS_FOLDER_CHOICE, FOLDER_QUESTION, type ProjectSubfolder } from '../ui/projectSetup';
import { folderQuestionDisplay, setupDisplay } from '../ui/elicitationDisplay';
import type { SetupAnswers } from '../types/index';
import { BRANCH_DESCRIPTION, BRANCH_NAME_PATTERN_SOURCE, DEFAULT_FIRST_BRANCH, FIRST_BRANCH_QUESTION } from '../core/branchNameRule';
import { PROJECT_NAME_PATTERN_SOURCE } from '../core/projectNameRule';
import { SETUP_COPY } from '../core/setupCopy';
import { NEW_PROJECT, type NewProjectGaps, type OrgRef, type ProjectRef } from '../core/initPlan';
import { binName } from './binName';
import { CHOICE_COPY, CHOICE_QUESTION, NO, SCOPE_COPY, SET_UP_QUESTION, YES, encryptLine, type SetupChoice } from '../core/setupChoice';
import { PROTECTED_NO, PROTECTED_YES, protectedQuestion } from './projectCreateCommand';

export interface SetupFormInput {
  /** The organization, when it is decided. */
  readonly org?: OrgRef;
  /** The organizations to choose between, when the organization is the question. */
  readonly orgChoices?: readonly OrgRef[];
  /** The organization's existing projects, when "which project" is a question ("new" is always one more answer). */
  readonly projects?: readonly ProjectRef[];
  /** The existing project the folder is being linked to, when one is chosen. */
  readonly existingProject?: ProjectRef;
  /** That project's branches, when "which branch" is the question. */
  readonly branchChoices?: readonly BranchChoice[];
  /** The answers a new project still needs, when it is being created and some are missing. */
  readonly gaps?: NewProjectGaps;
  /** What was typed already. */
  readonly answers: SetupAnswers;
  /** How many variables the folder's `.env` holds; 0 when it has none or there is no `.env`. */
  readonly variables: number;
  /** The name offered for a new project, when there is a sensible one. */
  readonly suggestedName?: string;
  /** `--env-path` and `--dry-run` as typed: the rerun repeats them. */
  readonly envPath?: string;
  readonly dryRun?: boolean;
  /** True under `capy-dev`, which does not set `CAPY_BIN_NAME`: the rerun then names `capy-dev`. */
  readonly devMode?: boolean;
  /** When "which folder" is the question (no `--folder` was typed): this folder and the subfolders offered. Asked alone. */
  readonly folderChoices?: FolderChoices;
  /** The folder being set up, as its full path (shown in the table). */
  readonly folder?: string;
  /** True inside a git repository, where keep.lock can be shared; with `askShare` false the answer is `answers.shareAnswer`. */
  readonly inGit?: boolean;
  /** When the terminal's encrypt confirm is the question: a new project, a `.env` with variables, no `--encrypt-env`. */
  readonly askEncrypt?: EncryptQuestion;
  /** True when "keep this setup to the folder, or share it through Git" is a question (a git repository, no `--share-setup`). */
  readonly askShare?: boolean;
  /** CAP-936: when the Set up step is the question (no `--choice`). Asked alone, after the organization. */
  readonly setUp?: SetUpQuestion;
  /** The .env is tracked by Git: the Set up step says its values stay in Git history (run 18). */
  readonly envInGit?: boolean;
  /** CAP-936: `--choice import`: the project question offers only existing projects. */
  readonly existingOnly?: boolean;
}

/** The Set up step: the choices that fit (none when one fits, then `fixed`), and the scope's defaults. */
export interface SetUpQuestion {
  readonly offered: readonly SetupChoice[];
  /** The one choice that fits, when it is not asked. */
  readonly fixed?: SetupChoice;
  /**
   * CAP-941: a "Create a new Capy project" choice fits, so the new project's name and first branch are asked in the
   * same form (one round trip after the code). They are used only by that choice.
   */
  readonly newProject?: { readonly gaps: NewProjectGaps; readonly suggestedName?: string };
  /** CAP-960: package.json's local scripts that setup can wrap with `capy run`; the question is asked only when there are some. */
  readonly scripts?: readonly string[];
  /**
   * Discover's yes in a Keep conversation already chose to create the project from this folder, so Set up
   * asks only what is still open: name, branch, sharing, then the local scripts, in that order.
   */
  readonly managed?: true;
}

/** The folder question's choices: this folder (its full path) and every project subfolder, with what marks each. */
export interface FolderChoices {
  readonly here: string;
  readonly subfolders: readonly ProjectSubfolder[];
}

/** What the encrypt confirm names: asked once the project's name and first branch are known, as the terminal asks it. */
export interface EncryptQuestion {
  readonly variables: number;
  readonly project: string;
  readonly org: string;
  readonly branch: string;
}

/** The answers `--share-setup` takes. */
export const SHARE_YES = 'yes';
export const SHARE_NO = 'no';

/** A typed folder: a relative or absolute path with only characters that are safe in a shell word. */
export const FOLDER_PATTERN_SOURCE = '^[A-Za-z0-9_@%+=:,./~-]+$';

/** One of an existing project's branches, as the form offers it. */
export interface BranchChoice {
  readonly name: string;
  readonly isProtected: boolean;
}

/** A regular-expression source that matches exactly one of `values`. */
function oneOf(values: readonly string[]): string {
  return `^(${values.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
}

/** A value as the shell takes it: as it is when it is plain, else in single quotes. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `--flag value` with the typed value, else with the placeholder when the flag is a question, else nothing. */
function flagWords(flag: string, typed: string | undefined, placeholder: string | undefined): readonly string[] {
  if (typed !== undefined) return [flag, shellWord(typed)];
  return placeholder === undefined ? [] : [flag, placeholder];
}

function rerunCommand(input: SetupFormInput): string {
  const { answers, gaps } = input;
  return [
    binName(input.devMode === true),
    ...flagWords('--folder', answers.folder, input.folderChoices === undefined ? undefined : '<folder>'),
    ...flagWords('--env-path', input.envPath, undefined),
    ...(input.dryRun === true ? ['--dry-run'] : []),
    ...flagWords('--org', answers.org, input.orgChoices === undefined ? undefined : '<org>'),
    ...flagWords('--project', answers.project, input.projects === undefined ? undefined : '<project>'),
    ...flagWords('--name', answers.name, gaps?.name === true || input.setUp?.newProject?.gaps.name === true ? '<name>' : undefined),
    ...flagWords('--branch', answers.branch, gaps?.branch === true || input.branchChoices !== undefined || input.setUp?.newProject?.gaps.branch === true ? '<branch>' : undefined),
    ...flagWords('--protected', answers.protectedAnswer, gaps?.isProtected === true ? '<protected>' : undefined),
    ...flagWords('--share-setup', answers.shareAnswer, input.askShare === true ? '<share>' : undefined),
    ...flagWords('--encrypt-env', answers.encryptAnswer, input.askEncrypt === undefined ? undefined : '<encrypt>'),
    ...flagWords('--choice', answers.choice ?? input.setUp?.fixed, input.setUp !== undefined && input.setUp.offered.length > 0 ? '<choice>' : undefined),
    ...flagWords('--discover', answers.discoverAnswer, input.setUp === undefined ? undefined : '<discover>'),
    ...flagWords('--deployments', answers.deploymentsAnswer, input.setUp === undefined ? undefined : '<deployments>'),
    ...flagWords('--run-scripts', answers.runScriptsAnswer, (input.setUp?.scripts?.length ?? 0) > 0 ? '<run_scripts>' : undefined),
    ...flagWords('--pr', answers.prAnswer, undefined),
    '--json',
  ].join(' ');
}

function orgField(orgs: readonly OrgRef[]): ElicitationField {
  return {
    name: 'org',
    type: 'string',
    pattern: oneOf(orgs.map((o) => o.id)),
    question: SETUP_COPY.org.question,
    description: SETUP_COPY.org.description,
    options: orgs.map((o) => ({ value: o.id, label: o.name, description: SETUP_COPY.org.optionDescription(o.name) })),
  };
}

function projectField(projects: readonly ProjectRef[], variables: number, existingOnly = false): ElicitationField {
  return {
    name: 'project',
    type: 'string',
    pattern: oneOf([...(existingOnly ? [] : [NEW_PROJECT]), ...projects.map((p) => p.id)]),
    question: SETUP_COPY.project.question,
    description: SETUP_COPY.project.description,
    options: [
      ...(existingOnly ? [] : [{
        value: NEW_PROJECT,
        label: SETUP_COPY.project.newLabel,
        description: variables > 0 ? SETUP_COPY.project.newWithEnv : SETUP_COPY.project.newEmpty,
      }]),
      ...projects.map((p) => ({
        value: p.id,
        label: p.name,
        description: variables > 0 ? SETUP_COPY.project.existingWithEnv : SETUP_COPY.project.existingEmpty,
      })),
    ],
  };
}

function nameField(suggestedName: string | undefined): ElicitationField {
  return {
    name: 'name',
    type: 'string',
    pattern: PROJECT_NAME_PATTERN_SOURCE,
    question: SETUP_COPY.name.question,
    description: SETUP_COPY.name.description,
    ...(suggestedName === undefined ? {} : { default: suggestedName, defaultDescription: SETUP_COPY.name.suggested }),
  };
}

/** A Set up field as Keep asks it: its own short question, with nothing under it. */
function conversationField(field: ElicitationField, question: string): ElicitationField {
  const { description: _description, ...rest } = field;
  return { ...rest, question };
}

function branchField(answers: SetupAnswers): ElicitationField {
  return {
    name: 'branch',
    type: 'string',
    pattern: BRANCH_NAME_PATTERN_SOURCE,
    question: FIRST_BRANCH_QUESTION,
    default: answers.branch ?? DEFAULT_FIRST_BRANCH,
    defaultDescription: SETUP_COPY.firstBranch.suggested,
    description: BRANCH_DESCRIPTION,
  };
}

/** Which of an existing project's branches to use: a choice among them, with no default, so nothing is picked for the human. */
function existingBranchField(branches: readonly BranchChoice[]): ElicitationField {
  return {
    name: 'branch',
    type: 'string',
    pattern: oneOf(branches.map((b) => b.name)),
    question: SETUP_COPY.branch.question,
    description: SETUP_COPY.branch.description,
    options: branches.map((b) => ({
      value: b.name,
      label: b.isProtected ? `${b.name} ${SETUP_COPY.branch.protectedMark}` : b.name,
      description: b.isProtected ? SETUP_COPY.access.protected : SETUP_COPY.access.open,
    })),
  };
}

function protectedField(answers: SetupAnswers): ElicitationField {
  return {
    name: 'protected',
    type: 'string',
    pattern: `^(${PROTECTED_YES}|${PROTECTED_NO})$`,
    question: protectedQuestion(answers.branch),
    default: answers.protectedAnswer === PROTECTED_YES ? PROTECTED_YES : PROTECTED_NO,
    description: SETUP_COPY.access.description,
    options: [
      { value: PROTECTED_YES, label: SETUP_COPY.yes, description: SETUP_COPY.access.protected },
      { value: PROTECTED_NO, label: SETUP_COPY.no, description: SETUP_COPY.access.open },
    ],
  };
}

/**
 * Which folder to set up, as the terminal's folder picker asks it: this folder, the subfolders that look like a
 * project, or a path the human types. A typed path is checked on the rerun (`--folder` must be an existing folder).
 */
function folderField(choices: FolderChoices): ElicitationField {
  return {
    name: 'folder',
    type: 'string',
    format: 'folder',
    pattern: FOLDER_PATTERN_SOURCE,
    question: FOLDER_QUESTION,
    options: [
      { value: '.', label: THIS_FOLDER_CHOICE, description: SETUP_COPY.folder.thisFolderDescription(choices.here) },
      // What each holds, so the human can tell the folder with the .env from one with only a package file (run 17).
      ...choices.subfolders.map(({ name, marker }) => ({ value: name, label: `${name}/`, description: marker === '.env' ? SETUP_COPY.folder.hasEnv : SETUP_COPY.folder.hasMarker(marker) })),
    ],
    other: true,
  };
}

/** Keepless (this folder only) or shared through Git: the terminal's question, choices and descriptions, word for word. */
function shareField(): ElicitationField {
  return {
    name: 'share',
    type: 'string',
    pattern: `^(${SHARE_YES}|${SHARE_NO})$`,
    question: SETUP_SHARING_QUESTION,
    options: [
      { value: SHARE_NO, label: SHARE_CHOICE.folderOnly.label, description: SHARE_CHOICE.folderOnly.description },
      { value: SHARE_YES, label: SHARE_CHOICE.shared.label, description: SHARE_CHOICE.shared.description },
    ],
  };
}

/** The terminal's confirm before a new project encrypts the `.env` and pushes it; No creates nothing. */
function encryptField(q: EncryptQuestion): ElicitationField {
  const secrets = SETUP_COPY.encrypt.secrets(q.variables);
  return {
    name: 'encrypt',
    type: 'string',
    pattern: `^(${SHARE_YES}|${SHARE_NO})$`,
    question: SETUP_COPY.encrypt.question(secrets, q.project, q.org, q.branch),
    description: SETUP_COPY.encrypt.description,
    options: [
      { value: SHARE_YES, label: SETUP_COPY.yes, description: SETUP_COPY.encrypt.yes(q.project, secrets) },
      { value: SHARE_NO, label: SETUP_COPY.no, description: SETUP_COPY.encrypt.no },
    ],
  };
}

/** CAP-936: the choice (3k §2), only the choices that fit, with the CLI's own labels and descriptions. */
function choiceField(offered: readonly SetupChoice[], fixed?: SetupChoice): ElicitationField {
  return {
    name: 'choice',
    type: 'string',
    pattern: oneOf(offered),
    question: CHOICE_QUESTION,
    ...(fixed === undefined ? {} : { default: fixed }),
    options: offered.map((c) => ({ value: c, label: CHOICE_COPY[c].label, description: CHOICE_COPY[c].description })),
  };
}

/** CAP-936: one scope checkbox (3k §3), on by default. */
function scopeField(name: 'discover' | 'deployments'): ElicitationField {
  const copy = SCOPE_COPY[name];
  return {
    name,
    type: 'string',
    pattern: `^(${YES}|${NO})$`,
    question: SETUP_COPY.scope.question(copy.label),
    default: YES,
    description: copy.description,
    options: [{ value: YES, label: copy.choices.yes }, { value: NO, label: copy.choices.no }],
  };
}

/** CAP-960: "Encrypt your local secrets?"; on by default like the scope boxes. */
function runScriptsField(scripts: readonly string[], bin: string): ElicitationField {
  const copy = SCOPE_COPY.runScripts;
  return {
    name: 'run_scripts',
    type: 'string',
    pattern: `^(${YES}|${NO})$`,
    question: SETUP_COPY.scope.question(copy.label),
    default: YES,
    description: copy.description,
    options: [{ value: YES, label: copy.choices.yes }, { value: NO, label: copy.choices.no }],
  };
}

function fieldsOf(input: SetupFormInput): readonly ElicitationField[] {
  const { gaps } = input;
  // The folder decides everything after it (its .env, whether it is in Git), so it is asked alone.
  if (input.folderChoices !== undefined) return [folderField(input.folderChoices)];
  // The Set up step decides which project questions follow, so it is asked alone too.
  // CAP-941: with the new project's name, first branch and sharing in the same form, so they are one round trip.
  if (input.setUp?.managed === true) {
    const np = input.setUp.newProject;
    return [
      ...(np?.gaps.name === true ? [conversationField(nameField(np.suggestedName), SETUP_COPY.conversation.name)] : []),
      ...(np?.gaps.branch === true ? [conversationField(branchField(input.answers), SETUP_COPY.conversation.branch)] : []),
      ...(input.askShare === true ? [shareField()] : []),
      ...((input.setUp.scripts?.length ?? 0) > 0 && input.answers.runScriptsAnswer === undefined ? [runScriptsField(input.setUp.scripts ?? [], binName(input.devMode === true))] : []),
    ];
  }
  if (input.setUp !== undefined) {
    const np = input.setUp.newProject;
    return [
      // CAP-978: with one choice that fits, it is still a field (one option, prefilled), shown but never asked.
      ...(input.setUp.offered.length > 0 ? [choiceField(input.setUp.offered)] : input.setUp.fixed !== undefined ? [choiceField([input.setUp.fixed], input.setUp.fixed)] : []),
      scopeField('discover'),
      scopeField('deployments'),
      ...((input.setUp.scripts?.length ?? 0) > 0 ? [runScriptsField(input.setUp.scripts ?? [], binName(input.devMode === true))] : []),
      ...(np?.gaps.name === true ? [nameField(np.suggestedName)] : []),
      ...(np?.gaps.branch === true ? [branchField(input.answers)] : []),
      ...(input.askShare === true ? [shareField()] : []),
    ];
  }
  return [
    ...(input.orgChoices === undefined ? [] : [orgField(input.orgChoices)]),
    ...(input.projects === undefined ? [] : [projectField(input.projects, input.variables, input.existingOnly === true)]),
    ...(input.branchChoices === undefined ? [] : [existingBranchField(input.branchChoices)]),
    ...(gaps?.name === true ? [nameField(input.suggestedName)] : []),
    ...(gaps?.branch === true ? [branchField(input.answers)] : []),
    ...(gaps?.isProtected === true ? [protectedField(input.answers)] : []),
    ...(input.askShare === true ? [shareField()] : []),
    ...(input.askEncrypt === undefined ? [] : [encryptField(input.askEncrypt)]),
  ];
}

/** The project cell of the summary: an existing project is not known yet; a new one is known by its typed name. */
function projectCell(input: SetupFormInput): string | undefined {
  if (input.projects !== undefined) return undefined;
  return input.existingProject?.name ?? input.answers.name;
}

/** The table's sharing row: still to choose, or the answer typed; none outside Git or while the folder is the question. */
function sharingCell(input: SetupFormInput): { readonly sharing?: 'ask' | 'shared' | 'folder-only' } {
  if (input.folderChoices !== undefined || input.inGit !== true) return {};
  if (input.askShare === true) return { sharing: 'ask' };
  return { sharing: input.answers.shareAnswer === SHARE_YES ? 'shared' : 'folder-only' };
}

export function setupForm(input: SetupFormInput): ElicitationForm {
  if (input.setUp !== undefined) return setUpForm(input, input.setUp);
  return {
    kind: 'form',
    question: SETUP_COPY.formQuestion,
    details: {
      ...(input.folderChoices === undefined ? {} : { folder: { here: input.folderChoices.here, subfolders: input.folderChoices.subfolders.map((s) => s.name) } }),
      ...(input.org === undefined ? {} : { org: { id: input.org.id, name: input.org.name } }),
      ...(input.orgChoices === undefined ? {} : { orgs: input.orgChoices.map((o) => ({ id: o.id, name: o.name })) }),
      ...(input.projects === undefined ? {} : { projects: input.projects.map((p) => ({ id: p.id, name: p.name })) }),
      ...(input.existingProject === undefined ? {} : { project: { id: input.existingProject.id, name: input.existingProject.name } }),
      ...(input.branchChoices === undefined ? {} : { branches: input.branchChoices.map((b) => ({ name: b.name, protected: b.isProtected })) }),
      // Only a new project needs these; with an existing project chosen they are left out.
      ...(input.projects !== undefined && input.gaps !== undefined ? { new_project_fields: fieldsOf({ ...input, orgChoices: undefined, projects: undefined, askShare: false, askEncrypt: undefined }).map((f) => f.name) } : {}),
      variables: input.variables,
    },
    display: input.folderChoices !== undefined ? folderQuestionDisplay(input.folderChoices.here) : setupDisplay({
      org: input.org?.name,
      project: projectCell(input),
      branch: input.answers.branch,
      // Setup never asks protection: without --protected the first branch starts open, so the table says No, not "to choose".
      isProtected: input.answers.protectedAnswer === PROTECTED_YES,
      variables: input.variables,
      projectChoice: input.projects !== undefined,
      linkOnly: input.existingOnly === true,
      existingProject: input.existingProject !== undefined,
      firstBranchOfExisting: input.existingProject !== undefined && input.gaps?.branch === true,
      branchDescription: BRANCH_DESCRIPTION,
      ...(input.folderChoices === undefined ? { folder: input.folder } : {}),
      ...sharingCell(input),
    }),
    fields: fieldsOf(input),
    answer: { rerun: rerunCommand(input) },
  };
}

/**
 * CAP-936: the Set up step as the agent asks it. The encrypt line is fixed (in `display` and `details`), never a field:
 * answering the step is the yes to it, and choosing skip creates nothing. Declining the whole step (Cancel) stops.
 */
function setUpForm(input: SetupFormInput, setUp: SetUpQuestion): ElicitationForm {
  const encrypt = encryptLine(input.variables);
  return {
    kind: 'form',
    question: SET_UP_QUESTION,
    details: {
      step: 'set_up',
      ...(input.org === undefined ? {} : { org: { id: input.org.id, name: input.org.name } }),
      choices: setUp.offered.length > 0 ? setUp.offered : [setUp.fixed],
      always: { encrypt: SCOPE_COPY.encrypt.label, ...(encrypt === undefined ? {} : { encrypt_line: encrypt }) },
      variables: input.variables,
      ...((setUp.scripts?.length ?? 0) > 0 ? { scripts: setUp.scripts } : {}),
      ...(setUp.newProject === undefined ? {} : { new_project_fields: fieldsOf(input).map((f) => f.name).filter((n) => n === 'name' || n === 'branch') }),
    },
    // No summary box on the Set up step (Vincent, 2026-11-30): the question and its fields say it all.
    display: '',
    fields: fieldsOf(input),
    answer: { rerun: rerunCommand(input) },
  };
}
