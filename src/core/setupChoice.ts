/**
 * The Set up step (CAP-936; spec 3k §2 and §3, user flow Step 6 turn 1): what Capy sets up in a folder that is not a
 * project yet, asked once, in one screen, after sign-in and before the project questions.
 *
 *   - The choice (3k §2), only the choices that fit the folder: a `.env` with secrets offers "Use Capy in an existing
 *     codebase", no `.env` offers "Start a new project from scratch", an organization with a project offers "Import
 *     Capy into a new codebase" (link this folder to it). "Skip project setup for now" is always a way out. When only
 *     one choice fits, it is not asked.
 *   - The scope (3k §3): encrypting the `.env` is always on and is not a checkbox; discovering application services
 *     and managing secrets deployments are on unless the person turns them off.
 *   - Answering it is the yes to encrypting the `.env`, so the terminal's separate encrypt confirm is not asked again.
 *     Skip (the terminal's "Not now") creates nothing and leaves the `.env` as it is.
 *
 * The terminal (`ui/setupScreen.ts`), the agent's form (`commands/setupForm.ts`) and Keep use these words, word for word.
 * Pure: no I/O.
 */
import { ERROR_CODES } from '../types/index';

export type SetupChoice = 'existing' | 'new' | 'import' | 'skip';

export const SETUP_CHOICES: readonly SetupChoice[] = ['existing', 'new', 'import', 'skip'];

export const YES = 'yes';
export const NO = 'no';

export const SET_UP_TITLE = 'Set up'; // COPY-FLAG
export const SET_UP_QUESTION = 'What would you like Capy to set up?'; // COPY-FLAG
export const CHOICE_QUESTION = 'How are you using Capy here?'; // COPY-FLAG

/** Labels are Vincent's (2026-11-26); "Import" means: link this folder to a project that exists (2026-11-27). */
export const CHOICE_COPY: Readonly<Record<SetupChoice, { readonly label: string; readonly description: string }>> = {
  existing: { label: 'Use Capy in an existing codebase', description: 'Import this folder\'s .env into a new Capy project.' }, // COPY-FLAG
  new: { label: 'Start a new project from scratch', description: 'Create a new Capy project. There is no .env to import.' }, // COPY-FLAG
  import: { label: 'Import Capy into a new codebase', description: 'Link this folder to a Capy project that already exists.' }, // COPY-FLAG
  skip: { label: 'Skip project setup for now', description: 'Nothing is created and the .env is left as it is. Run setup again later.' }, // COPY-FLAG
};

/** 3k §3, each with its description. Encrypting is always on. */
export const SCOPE_COPY = {
  encrypt: { label: 'Encrypt your local .env and manage secrets with Capy', description: 'Always on.' }, // COPY-FLAG
  discover: { label: 'Discover application services', description: 'Capy scans your codebase, finds where each secret is stored and used, and has it managed through Capy.' }, // COPY-FLAG
  deployments: { label: 'Manage secrets deployments', description: 'Capy scans your codebase and lets you connect it to your infrastructure, to automate secrets deployments to the right environments.' }, // COPY-FLAG
} as const;

/** The fixed encrypt line. With no secrets it is not shown. */
export function encryptLine(variables: number): string | undefined {
  return variables > 0 ? `Encrypt these ${variables} secrets` : undefined; // COPY-FLAG: the terminal's own words
}

/** The button that confirms the whole step: it says what happens. */
export function confirmLabel(choice: SetupChoice, variables: number): string {
  if (choice === 'existing' && variables > 0) return `Encrypt ${variables} secrets and set up`; // COPY-FLAG
  if (choice === 'import') return 'Link and set up'; // COPY-FLAG
  return 'Set up'; // COPY-FLAG
}

export const NOT_NOW = 'Not now'; // COPY-FLAG
export const NOT_NOW_MESSAGE = 'Not set up. Nothing was created and your .env was not modified. Run setup again when you\'re ready.'; // COPY-FLAG

/** The choices that fit the folder, skip left out: a `.env` with secrets, or none; and whether the org has a project. */
export function fittingChoices(variables: number, projectCount: number): readonly SetupChoice[] {
  return [variables > 0 ? 'existing' : 'new', ...(projectCount > 0 ? ['import' as const] : [])];
}

/** The choices offered: when only one fits it is not asked (the person can still decline the whole step). */
export function offeredChoices(variables: number, projectCount: number): readonly SetupChoice[] {
  const fitting = fittingChoices(variables, projectCount);
  return fitting.length > 1 ? [...fitting, 'skip'] : [];
}

/** What the person chose, and what they want set up. */
export interface SetUpAnswer {
  readonly choice: SetupChoice;
  readonly discover: boolean;
  readonly deployments: boolean;
}

export interface ChoiceProblem {
  readonly code: string;
  readonly message: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** A typed `--choice`, `--discover` or `--deployments` that is not one of its values. Checked before anything is read. */
export function setUpFlagProblem(answers: { readonly choice?: string; readonly discoverAnswer?: string; readonly deploymentsAnswer?: string }): ChoiceProblem | null {
  if (answers.choice !== undefined && !SETUP_CHOICES.includes(answers.choice as SetupChoice)) {
    return { code: ERROR_CODES.SETUP_CHOICE_INVALID, message: `--choice takes ${SETUP_CHOICES.join(', ')}.`, extra: { options: SETUP_CHOICES } }; // COPY-FLAG
  }
  for (const [flag, value] of [['--discover', answers.discoverAnswer], ['--deployments', answers.deploymentsAnswer]] as const) {
    if (value !== undefined && value !== YES && value !== NO) {
      return { code: ERROR_CODES.SETUP_SCOPE_INVALID, message: `${flag} takes yes or no.`, extra: { options: [YES, NO] } }; // COPY-FLAG
    }
  }
  return null;
}

/**
 * A typed `--choice` that does not fit the folder or the other answers: refused with a next step, never guessed around.
 * `typedProject` is `--project` as typed (`new` for a new project).
 */
export function choiceFitProblem(choice: SetupChoice, variables: number, projectCount: number, typedProject: string | undefined, newProject: string): ChoiceProblem | null {
  if (choice === 'skip') return null;
  const fitting = fittingChoices(variables, projectCount);
  if (!fitting.includes(choice)) {
    const why = choice === 'existing' ? 'this folder has no .env with secrets to import'
      : choice === 'new' ? 'this folder\'s .env has secrets, so setting it up imports them'
        : 'this organization has no project to link to';
    return {
      code: ERROR_CODES.SETUP_CHOICE_UNAVAILABLE,
      message: `"${CHOICE_COPY[choice].label}" doesn't fit here: ${why}. Ask the human again with the choices that fit: ${fitting.map((c) => c).join(', ')}, or skip.`, // COPY-FLAG
      extra: { choices: [...fitting, 'skip'] },
    };
  }
  if (typedProject === undefined) return null;
  if ((choice === 'existing' || choice === 'new') && typedProject !== newProject) {
    return {
      code: ERROR_CODES.SETUP_CHOICE_UNAVAILABLE,
      message: `"${CHOICE_COPY[choice].label}" creates a new project, but --project names an existing one. To link this folder to it, use --choice import.`, // COPY-FLAG
      extra: { choices: fitting },
    };
  }
  if (choice === 'import' && typedProject === newProject) {
    return {
      code: ERROR_CODES.SETUP_CHOICE_UNAVAILABLE,
      message: `"${CHOICE_COPY.import.label}" links an existing project, but --project is new. To create a new project, use --choice ${variables > 0 ? 'existing' : 'new'}.`, // COPY-FLAG
      extra: { choices: fitting },
    };
  }
  return null;
}

/** The answer the typed flags give, when `--choice` was typed: scope items default to on. */
export function typedSetUp(answers: { readonly choice?: string; readonly discoverAnswer?: string; readonly deploymentsAnswer?: string }): SetUpAnswer | undefined {
  if (answers.choice === undefined) return undefined;
  return { choice: answers.choice as SetupChoice, discover: answers.discoverAnswer !== NO, deployments: answers.deploymentsAnswer !== NO };
}
