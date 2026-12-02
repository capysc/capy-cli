/**
 * `capy setup` through the Keep conversation (CAP-921, spec 3m "Two-way: how it works" and "Goals and checkpoints").
 *
 * The agent talks to the conversation only through the CLI:
 *   - `capy setup --conversation --json` (until the Keep page ships, the conversation is opt-in): where setup would ask
 *     its folder questions in chat, it opens a conversation instead and returns its link (CONVERSATION_OPEN, exit 3).
 *   - `capy setup --wait [--flow <id>] [--wait-seconds N] --json`: one bounded wait. It sends the next question to Keep,
 *     waits for the person, and exits with one of CONVERSATION_WAITING, CONVERSATION_STEP_DONE (exit 3; run it again)
 *     or the finished setup (exit 0, `conversation.code` CONVERSATION_DONE).
 *   - `--note -`: a plain-text note from the agent, read from stdin, shown in Keep in its own box.
 *   - `--cancel`: ends the conversation.
 *
 * The CLI owns the order: each question is the setup step's own elicitation, and its answer becomes the same flag an
 * agent would have passed. The agent gets the CLI's JSON only, never a key or a decrypted record.
 */
import { createHash } from 'crypto';
import { CapyError, ERROR_CODES } from '../types/index';
import { STEP_FAILURE_COPY, stepFailure } from '../core/stepFailure';
import type { ElicitationField, ElicitationForm } from '../ui/elicitation';
import { conversationFingerprint, conversationUrl, ConversationRun, ConversationStop, openConversation, type EngineDeps } from '../conversation/engine';
import { cleanNote, formValues, type Goal, type GoalStatus } from '../conversation/protocol';
import type { ConversationAbout, ConversationState } from '../conversation/recovery';
import { DISCOVERY_COPY } from '../core/discovery/findings';
import { binName } from './binName';
import { refusalJson, type Refusal } from './refusal';
import { OutputCapture, scrubbedOutput, pieces } from '../conversation/outputStream';
import type { FolderAnswers, SetupOutcome } from './setupCommand';
import { refusalFor } from './projectLifecycleCommand';
import { timedWait } from '../utils/timingLog';

/**
 * CAP-957: one wait runs through every step the human answers in Keep, so the agent spends no turn per step. It stays
 * under the service's 300-second lease.
 */
export const DEFAULT_WAIT_SECONDS = 280;
export const MAX_WAIT_SECONDS = 300;
/** CAP-983 (spec 3o rule 7): how long a wait gives Keep's pairing tab to open the conversation before the link is shown. */
export const KEEP_OPEN_SECONDS = 45;

export interface ConversationIdentity {
  readonly userId: string;
  readonly orgId: string;
  /** The Transport this machine's keys came from, from its own key file (MUST 3). */
  readonly transportId: string;
}

export type ConversationUnavailableReason = 'not_signed_in' | 'no_transport_record' | 'no_local_key' | 'refused';

const UNAVAILABLE_MESSAGES: Readonly<Record<ConversationUnavailableReason, string>> = {
  not_signed_in: 'Keep can\'t ask these questions yet: this machine is not signed in. Ask them in chat this time.', // COPY-FLAG
  no_transport_record: 'Keep can\'t ask these questions: this machine\'s keys don\'t say which Transport they came from, so Keep can\'t prove it is talking to this machine. Ask them in chat.', // COPY-FLAG
  no_local_key: 'Keep can\'t ask these questions: this machine has no local key for this organization. Ask them in chat.', // COPY-FLAG
  refused: 'Keep could not open a conversation for these questions. Ask them in chat.', // COPY-FLAG
};

/**
 * `--conversation` was asked for but can't be held: the same question, to ask in chat, under its own code (not
 * CONVERSATION_UNAVAILABLE, which a wait uses for "try again") and the reason
 * (never the chat question passed off as if nothing happened).
 */
function unavailable(question: Refusal, reason: ConversationUnavailableReason): ConversationOutcome {
  return refusal({
    ...question,
    code: ERROR_CODES.CONVERSATION_ASK_IN_CHAT,
    message: `${UNAVAILABLE_MESSAGES[reason]} ${question.message}`,
    exitCode: 3,
    extra: { ...question.extra, conversation_unavailable: { reason, asked_as: question.code } },
  });
}

export interface ConversationSetupDeps {
  readonly engine: EngineDeps;
  /** Who is signed in on this machine, or null when nobody is or the keys name no Transport. */
  readonly identity: () => Promise<ConversationIdentity | null>;
  /** Why `identity` is null, when it is: said in CONVERSATION_UNAVAILABLE instead of quietly asking in chat. */
  readonly unavailableReason?: () => ConversationUnavailableReason;
  /** The setup steps with these answers typed (setupOutcome over the real steps). */
  readonly setup: (answers: FolderAnswers) => Promise<SetupOutcome>;
  readonly keepOrigin: string;
  readonly folder: string;
  /**
   * Runs one setup step in the folder the person chose in Keep (a subfolder of `folder`), then comes back; null when
   * it is not an existing folder. Without it, every step runs in `folder`.
   */
  readonly inFolder?: <T>(path: string, step: () => Promise<T>) => Promise<T | null>;
  readonly devMode?: boolean;
  readonly now?: () => number;
  /** CAP-930: the command this run was started with (`capy setup --wait …`), shown in Keep before its output. */
  readonly command?: string;
  /** CAP-930: captures this run's stdout and stderr for Keep. Without it, nothing is streamed. */
  readonly capture?: () => OutputCapture;
}

/** CAP-930: the one line `capy setup --json` prints for this outcome, exactly as the agent gets it. */
export function outcomeLine(outcome: ConversationOutcome): string {
  return outcome.kind === 'refusal' ? refusalJson(outcome.refusal) : JSON.stringify(outcome.result);
}

export interface WaitOptions {
  readonly flow?: string;
  readonly waitSeconds?: number;
  readonly note?: string;
  readonly cancel?: boolean;
  /** The answers typed on this run, which win over the conversation's own. */
  readonly answers: FolderAnswers;
}

export type ConversationOutcome = SetupOutcome;

/**
 * The elicitation field each setup answer comes from, and the flag it becomes. The org is not one: it is chosen in
 * chat before the conversation, which is bound to it (3m decision Q3), so a form that asks it stays in chat.
 */
const ANSWER_KEYS: Readonly<Record<string, keyof FolderAnswers>> = {
  folder: 'folder', choice: 'choice', discover: 'discoverAnswer', deployments: 'deploymentsAnswer', project: 'project', name: 'name', branch: 'branch',
  protected: 'protectedAnswer', share: 'shareAnswer', encrypt: 'encryptAnswer', run_scripts: 'runScriptsAnswer',
};

/** The setup goals, in order (spec 3m "Goals and checkpoints"), and which question fields belong to each. */
const GOALS: ReadonlyArray<{ readonly id: string; readonly name: string; readonly fields: readonly string[] }> = [
  { id: 'pair', name: 'Unlock this device', fields: [] },
  { id: 'folder', name: 'Choose the folder', fields: ['folder'] },
  { id: 'choose', name: 'Project Configuration', fields: ['choice', 'discover', 'deployments', 'run_scripts'] },
  // Sharing is asked in the same form as the project, so it is one step with it (run 19). Encrypting the .env is
  // folded into the Set up step (Vincent, 2026-11-28).
  { id: 'project', name: 'Choose the project, branch and sharing', fields: ['project', 'name', 'branch', 'protected', 'share'] }, // COPY-FLAG
  { id: 'apply', name: 'Set up the folder', fields: ['encrypt'] },
  { id: 'summary', name: 'Summary', fields: [] },
];
const goalOf = (field: string): string => GOALS.find((goal) => goal.fields.includes(field))?.id ?? 'project';

/**
 * The goals as the conversation opens. A step already answered in chat (a typed flag such as `--folder`), or one before
 * the first question Keep asks, is done: run 19 showed "Choose the folder" still to do after it was answered in chat.
 */
const initialGoals = (typed: Readonly<Record<string, string>> = {}, first?: string): readonly Goal[] => {
  const firstIndex = first === undefined ? -1 : GOALS.findIndex((goal) => goal.id === first);
  return GOALS.map((goal, index) => {
    // Set up and Summary are work, not answers: a typed `--encrypt-env` never shows the folder as set up before it is.
    const answerable = goal.fields.length > 0 && goal.id !== 'apply' && goal.id !== 'summary';
    const done = goal.id === 'pair' || (index < firstIndex && answerable) || (goal.id !== first && answerable && goal.fields.every((field) => Object.hasOwn(typed, field)));
    return { id: goal.id, name: goal.name, status: done ? 'succeeded' : 'pending' };
  });
};
const withGoal = (goals: readonly Goal[], id: string, status: GoalStatus, result?: Readonly<Record<string, unknown>>): readonly Goal[] =>
  goals.map((goal) => (goal.id === id ? { ...goal, status, ...(result ? { result } : {}) } : goal));
const goalList = (goals: readonly Goal[]) => goals.map(({ id, name, status }) => ({ id, name, status }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isForm = (value: unknown): value is ElicitationForm =>
  typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'form' && Array.isArray((value as { fields?: unknown }).fields);

/**
 * The setup question this refusal carries, when it is one Keep can ask: any form whose fields all map to flags,
 * whatever the refusal's code (CAP-957; run 20 died because only INIT_INPUT_REQUIRED reached Keep, CAP-949).
 */
export function conversationQuestion(r: Refusal): ElicitationForm | null {
  const elicitation = r.extra?.elicitation;
  if (!isForm(elicitation) || elicitation.fields.length === 0) return null;
  return elicitation.fields.every((field) => Object.hasOwn(ANSWER_KEYS, field.name)) ? elicitation : null;
}

/**
 * CAP-957 (spec 3m "Every error handled, and conversations resumable"): a refused answer given in Keep is cleared and
 * asked again in Keep, after Keep says why. Keyed by the refusal's code: the answers it clears and what Keep says.
 */
const REASK: Readonly<Record<string, { readonly fields: readonly string[]; readonly says: (answers: Readonly<Record<string, string>>) => string }>> = {
  [ERROR_CODES.PROJECT_NAME_EXISTS]: { fields: ['name'], says: (a) => `${a.name ?? 'That name'} is already a project in this organization. Choose another name.` }, // COPY-FLAG
  [ERROR_CODES.PROJECT_NOT_FOUND]: { fields: ['project'], says: () => 'That project is no longer in this organization. Choose the project again.' }, // COPY-FLAG
  [ERROR_CODES.BRANCH_NOT_FOUND]: { fields: ['branch'], says: (a) => `${a.branch ?? 'That branch'} is not a branch of this project. Choose the branch again.` }, // COPY-FLAG
  [ERROR_CODES.SETUP_CHOICE_UNAVAILABLE]: { fields: ['choice'], says: () => 'That choice is not available for this folder. Choose again.' }, // COPY-FLAG
  [ERROR_CODES.SETUP_CHOICE_INVALID]: { fields: ['choice'], says: () => 'That choice is not available for this folder. Choose again.' }, // COPY-FLAG
  [ERROR_CODES.SETUP_SCOPE_INVALID]: { fields: ['discover', 'deployments'], says: () => 'Answer yes or no. Choose again.' }, // COPY-FLAG
};

/**
 * CAP-981: what Keep shows for a stop it can't ask is fixed copy for the refusal's `code`, never sentences taken out of
 * its message. Keep copy names no CLI command.
 */
const KEEP_STOP_COPY: Readonly<Record<string, string>> = {
  [ERROR_CODES.SERVICE_ERROR]: 'Capy\'s service could not finish this step.', // COPY-FLAG
  [ERROR_CODES.NETWORK_ERROR]: 'Capy could not reach its service.', // COPY-FLAG
  [ERROR_CODES.RATE_LIMITED]: 'Capy\'s service is busy right now.', // COPY-FLAG
  [ERROR_CODES.PERMISSION_DENIED]: 'Your account does not have access to do this.', // COPY-FLAG
  [ERROR_CODES.QUOTA_EXCEEDED]: 'This organization has reached its plan limit.', // COPY-FLAG
  [ERROR_CODES.CONVERSATION_STEP_REPEATED]: 'Setup asked the same question again after you answered it, so it was not asked a second time.', // COPY-FLAG
};
export function keepStopText(r: Pick<Refusal, 'code'>): string {
  const said = Object.hasOwn(KEEP_STOP_COPY, r.code) ? KEEP_STOP_COPY[r.code]! : 'Setup stopped before this step finished.'; // COPY-FLAG
  return `${said} Your answers are kept: your agent tells you what to do next, and this conversation carries on from here.`; // COPY-FLAG
}
/** CAP-981: a stop is "already shown" by its `code` and step, never by its message. */
const stopKey = (r: Pick<Refusal, 'code'>, step: string): string => `${r.code}:${step}`;

const refusal = (r: Refusal): ConversationOutcome => ({ kind: 'refusal', refusal: r });
const shellQuote = (value: string): string => (/^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
/** The wait names the folder too, so it finds the conversation from wherever the agent runs it (run 19). */
/** Starting again in Keep: `--conversation`, with the agent's title and description kept so the new one is described too. */
export const restartCommand = (bin: string, about?: ConversationAbout, answers: Readonly<Record<string, string>> = {}): string => `${bin} setup --conversation${
  about?.title !== undefined ? ` --title ${shellQuote(about.title)}` : ''}${about?.description !== undefined ? ` --description ${shellQuote(about.description)}` : ''}${answerFlags(answers)} --json`;

/**
 * CAP-957: every answer given in Keep, as the flags a new conversation starts from, so it shows those steps done. The
 * encrypt answer is never carried over: it is consent to that run only.
 */
const RESTART_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ['folder', '--folder'], ['choice', '--choice'], ['discover', '--discover'], ['deployments', '--deployments'], ['project', '--project'],
  ['name', '--name'], ['branch', '--branch'], ['protected', '--protected'], ['share', '--share-setup'], ['run_scripts', '--run-scripts'],
];
function answerFlags(answers: Readonly<Record<string, string>>): string {
  return RESTART_FLAGS.flatMap(([field, flag]) => (typeof answers[field] === 'string' && answers[field] !== '' ? [` ${flag} ${shellQuote(answers[field]!)}`] : [])).join('');
}
const waitCommand = (bin: string, id: string, folder: string): string => `${bin} setup --wait --folder ${shellQuote(folder)} --flow ${id} --json`;

/** The answers the conversation holds, as flags, with this run's typed ones winning. */
function answersFor(state: ConversationState, typed: FolderAnswers): FolderAnswers {
  const fromKeep = Object.fromEntries(Object.entries(state.answers).flatMap(([field, value]) => {
    const key = ANSWER_KEYS[field];
    return key ? [[key, value]] : [];
  })) as FolderAnswers;
  const typedOnly = Object.fromEntries(Object.entries(typed).filter(([, value]) => value !== undefined)) as FolderAnswers;
  return { ...fromKeep, ...typedOnly };
}

/**
 * Where setup would ask its folder questions in chat, opens a conversation and hands back its link. Falls back to the
 * chat question (unchanged) when this machine can't hold one: nobody signed in, or keys that name no Transport.
 */
/** The agent's title and description as the conversation keeps them: plain text like a note, or left out. */
export function aboutOf(intent: { readonly title?: string; readonly description?: string } | undefined): ConversationAbout | undefined {
  const title = intent?.title === undefined ? null : cleanNote(intent.title);
  const description = intent?.description === undefined ? null : cleanNote(intent.description);
  if (title === null && description === null) return undefined;
  return { ...(title !== null ? { title: [...title.replace(/\n+/g, ' ')].slice(0, MAX_TITLE_CHARS).join('') } : {}), ...(description !== null ? { description: [...description].slice(0, MAX_DESCRIPTION_CHARS).join('') } : {}) };
}
const MAX_TITLE_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 600;

export async function openSetupConversation(question: Refusal, deps: ConversationSetupDeps, answers: FolderAnswers, intent?: { readonly title?: string; readonly description?: string }): Promise<ConversationOutcome> {
  if (conversationQuestion(question) === null) return refusal(question);
  const identity = await deps.identity();
  if (identity === null) return unavailable(question, deps.unavailableReason?.() ?? 'not_signed_in');
  const bin = binName(deps.devMode === true);
  // CAP-957: a conversation already open for this folder is resumed, never a second one opened beside it (a restarted
  // agent, or one that ran setup again). Its link and wait come back as they were; the wait carries on from its answers.
  const open = deps.engine.store.list(identity.userId).filter((state) => state.folder === deps.folder && state.orgId === identity.orgId && state.purpose === 'setup');
  if (open.length > 0) return linkRefusal(open[0]!, open[0]!.goals, deps, bin, true);
  const typed = Object.fromEntries(Object.entries({
    // A typed `--folder` has already been entered, so the conversation's own folder is it.
    folder: answers.folder === undefined ? undefined : '.', choice: answers.choice, discover: answers.discoverAnswer, deployments: answers.deploymentsAnswer, project: answers.project, name: answers.name, branch: answers.branch,
    protected: answers.protectedAnswer, share: answers.shareAnswer, encrypt: answers.encryptAnswer, run_scripts: answers.runScriptsAnswer,
  }).filter(([, value]) => value !== undefined)) as Record<string, string>;
  let state: ConversationState;
  try {
    const about = aboutOf(intent);
    state = await openConversation(deps.engine, { ...identity, projectId: null, purpose: 'setup', folder: deps.folder, answers: typed, ...(about ? { about } : {}) });
  } catch (error) {
    // The service would not open one we can trust (no K_local, or deadlines that are not dates): ask in chat as before.
    if (error instanceof ConversationStop) return unavailable(question, error.code === ERROR_CODES.CONVERSATION_LOCAL_KEY_MISSING ? 'no_local_key' : 'refused');
    throw error;
  }
  const goals = initialGoals(typed, goalOf(conversationQuestion(question)!.fields[0]!.name));
  const opened = linkRefusal(state, goals, deps, bin, false);
  // CAP-930: the run that opened the conversation is run 1. Its output waits, scrubbed, until the page says hello.
  const printed = `${deps.command !== undefined ? `$ ${deps.command}\n` : ''}${outcomeLine(opened)}\n`;
  const pendingOutput = deps.capture === undefined ? [] : pieces({ stream: 'stdout', text: scrubbedOutput(printed) }).map((chunk) => ({ ...chunk, run: 1 }));
  deps.engine.store.save({ ...state, goals, ...(pendingOutput.length > 0 ? { runs: 1, pendingOutput } : {}) });
  return opened;
}

/** The conversation's link, as the agent shows it (CONVERSATION_OPEN, exit 3). */
function linkRefusal(state: ConversationState, goals: readonly Goal[], deps: ConversationSetupDeps, bin: string, resumed: boolean): ConversationOutcome {
  const fingerprint = conversationFingerprint(state.k);
  // CAP-983 (spec 3o): the tab that approved pairing is waiting and opens this conversation itself; a resumed one keeps its link.
  const opensInKeep = !resumed && state.opensInKeep === true;
  return refusal({
    code: ERROR_CODES.CONVERSATION_OPEN,
    message: resumed
      ? 'Setup for this folder is already open in Keep, so it carries on there. Show the human the link again, then run `answer.wait` at once and again whenever it exits 3.' // COPY-FLAG
      : opensInKeep
        ? 'Keep is opening setup by itself in the tab where the human approved pairing. Do not post the link. Tell the human to continue in Keep, then run `answer.wait` at once and again whenever it exits 3.' // COPY-FLAG
        : 'Setup continues in Keep. Show the human the link, then run `answer.wait` at once and again whenever it exits 3.', // COPY-FLAG
    exitCode: 3,
    extra: {
      flow_id: state.id,
      elicitation: {
        kind: 'link',
        url: conversationUrl(deps.keepOrigin, state),
        code: fingerprint,
        fingerprint,
        purpose: 'conversation',
        expires_at: state.openBy,
        opens_in_keep: opensInKeep,
        instructions: opensInKeep
          ? 'Keep opens this by itself in the tab where the human approved pairing. Show the link only if a wait refuses with CONVERSATION_NOT_OPENED_IN_KEEP.' // COPY-FLAG
          : 'Open this link to answer the setup questions in Keep. Keep shows the same fingerprint.', // COPY-FLAG
        answer: { wait: waitCommand(bin, state.id, state.folder) },
      },
      preview: { title: 'To set up Capy, choose…', steps: goals.filter((goal) => goal.id !== 'pair').map((goal) => goal.name), action: 'Open Capy to answer' }, // COPY-FLAG
      goals: goalList(goals),
      ends_at: state.endsAt,
      ...(resumed ? { resumed: true } : {}),
    },
  });
}

/** The open conversation this run means: the one named, or the only one opened in this folder. */
function pick(deps: ConversationSetupDeps, userId: string, flow: string | undefined): ConversationState | Refusal {
  const bin = binName(deps.devMode === true);
  if (flow !== undefined) {
    const state = deps.engine.store.load(userId, flow);
    if (state === null) return { code: ERROR_CODES.CONVERSATION_NOT_FOUND, message: `No open conversation ${flow} on this machine. Run \`${restartCommand(bin)}\` to start again.`, exitCode: 1, extra: { next_command: restartCommand(bin) } }; // COPY-FLAG
    // Setup runs in the folder it was opened in, never in another one the wait happens to run from.
    if (state.folder !== deps.folder) {
      return { code: ERROR_CODES.CONVERSATION_NOT_FOUND, message: `This conversation sets up another folder. Run the wait from ${state.folder}.`, exitCode: 1, extra: { flow_id: flow, folder: state.folder, next_command: waitCommand(bin, flow, state.folder) } }; // COPY-FLAG
    }
    return state;
  }
  const here = deps.engine.store.list(userId).filter((state) => state.folder === deps.folder);
  if (here.length === 1) return here[0]!;
  if (here.length === 0) return { code: ERROR_CODES.CONVERSATION_NOT_FOUND, message: `No open conversation for this folder. Run \`${restartCommand(bin)}\` to start again.`, exitCode: 1, extra: { next_command: restartCommand(bin) } }; // COPY-FLAG
  return {
    code: ERROR_CODES.CONVERSATION_CHOICE_REQUIRED,
    message: 'More than one conversation is open for this folder. Run the wait again with `--flow <id>`, naming one.', // COPY-FLAG
    exitCode: 1,
    extra: { conversations: here.map((state) => ({ flow_id: state.id, ends_at: state.endsAt, next_command: waitCommand(bin, state.id, state.folder) })) },
  };
}

/** A stop as the refusal the agent gets, each with its next step. */
function stopRefusal(stop: ConversationStop, bin: string, id: string, folder: string, about?: ConversationAbout, answers: Readonly<Record<string, string>> = {}): Refusal {
  const again = restartCommand(bin, about, answers);
  const messages: Readonly<Record<string, string>> = {
    CONVERSATION_CANCELLED: 'The human cancelled setup in Keep, so nothing more was answered. Ask them before you start again.', // COPY-FLAG
    CONVERSATION_EXPIRED: 'The conversation ran out of time, so nothing more was answered. Run setup again to start a new one.', // COPY-FLAG
    CONVERSATION_NOT_OPENED: 'This request expired before it was opened, so nothing was answered. Run setup again to start a new one.', // COPY-FLAG
    CONVERSATION_ENDED: 'The conversation has ended. Run setup again to start a new one.', // COPY-FLAG
    CONVERSATION_NOT_FOUND: 'The conversation is gone. Run setup again to start a new one.', // COPY-FLAG
    CONVERSATION_PAGE_KEY_PINNED: 'The conversation was opened by a browser that could not prove it holds your keys. Run setup again to start a new one.', // COPY-FLAG
    CONVERSATION_LEASE_INVALID: 'Another wait on this conversation is already running. Stop this one and let that one finish.', // COPY-FLAG
    CONVERSATION_REFUSED: 'The conversation failed a security check and was ended. Nothing it sent was used. Run setup again to start a new one.', // COPY-FLAG
    CONVERSATION_LOCAL_KEY_MISSING: 'This machine no longer holds the key this conversation needs. Run setup again to start a new one.', // COPY-FLAG
  };
  const message = messages[stop.code];
  if (message === undefined || stop.code === ERROR_CODES.CONVERSATION_LEASE_INVALID) {
    // Anything else is the service saying "not now" (rate limits, a wait still held, a lost connection): the
    // conversation is still open, so the next step is the same wait.
    return {
      code: stop.code === ERROR_CODES.CONVERSATION_LEASE_INVALID ? ERROR_CODES.CONVERSATION_LEASE_INVALID : ERROR_CODES.CONVERSATION_UNAVAILABLE,
      message: 'Keep could not be reached just now, or an earlier wait still holds the conversation. Run `answer.wait` again in a moment.', // COPY-FLAG
      exitCode: 3,
      extra: { flow_id: id, ...(stop.code !== ERROR_CODES.CONVERSATION_LEASE_INVALID ? { service_code: stop.code } : {}), answer: { wait: waitCommand(bin, id, folder) } },
    };
  }
  return { code: stop.code, message, exitCode: 1, extra: { flow_id: id, ...(stop.code === ERROR_CODES.CONVERSATION_CANCELLED ? {} : { next_command: again }) } };
}

/** The CLI code for an end that came from the page or the service. The page's own `code` never picks it. */
const endedCode = (event: { readonly outcome: string; readonly code?: string }, fromCli: boolean): string => {
  if (event.outcome === 'expired') return fromCli && event.code === 'CONVERSATION_NOT_OPENED' ? 'CONVERSATION_NOT_OPENED' : 'CONVERSATION_EXPIRED';
  return event.outcome === 'cancelled' ? 'CONVERSATION_CANCELLED' : 'CONVERSATION_ENDED';
};

const LEASE_RETRY_MS = 2_000;

/** Takes the conversation, waiting within this run's budget while an earlier (perhaps killed) wait still holds it. */
async function startRun(deps: ConversationSetupDeps, picked: ConversationState, waitSeconds: number, deadline: number): Promise<ConversationRun> {
  const now = deps.now ?? Date.now;
  const sleep = deps.engine.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    try {
      return await ConversationRun.start(deps.engine, picked, waitSeconds);
    } catch (error) {
      const busy = error instanceof ConversationStop && error.code === ERROR_CODES.CONVERSATION_LEASE_INVALID;
      if (!busy || now() + LEASE_RETRY_MS >= deadline) throw error;
      await sleep(LEASE_RETRY_MS);
    }
  }
}

const fingerprintOf = (form: ElicitationForm): string =>
  createHash('sha256').update(JSON.stringify([form.question, form.fields.map((field) => [field.name, field.options?.map((o) => o.value) ?? null])])).digest('hex').slice(0, 32);

/** The question as Keep shows it: the CLI's own elicitation, without the command an agent would run. */
/**
 * The form as the conversation protocol carries it (capy.conv.c.v1): only the keys Keep accepts. Keep refuses a record
 * with any other key, so fields added for chat (CAP-942 `ask`, CAP-951 `defaultDescription`) are left out here.
 */
const FORM_KEYS = ['kind', 'question', 'details', 'display', 'fields'] as const;
const FIELD_KEYS = ['name', 'type', 'format', 'pattern', 'question', 'description', 'default', 'options', 'other'] as const;
const OPTION_KEYS = ['value', 'label', 'description'] as const;
const pickKeys = (value: object, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([key, v]) => keys.includes(key) && v !== undefined));
/**
 * Keep shows the folder a question runs in as its own address bar (turn `folder`). CAP-981: it comes from the form's
 * structured `details.folder.here`, never from the display table. The display itself never goes to Keep: anything said
 * to the person there is a note (CAP-964).
 */
export const keepFolder = (form: ElicitationForm): string | undefined => {
  const folder: unknown = (form.details as Readonly<Record<string, unknown>> | undefined)?.folder;
  const here = typeof folder === 'object' && folder !== null ? (folder as Readonly<Record<string, unknown>>).here : undefined;
  return typeof here === 'string' && here !== '' ? here : undefined;
};
export const asTurnElicitation = (form: ElicitationForm): Readonly<Record<string, unknown>> => ({
  ...pickKeys(form, FORM_KEYS.filter((key) => key !== 'fields' && key !== 'display')),
  fields: form.fields.map((field) => ({
    ...pickKeys(field, FIELD_KEYS.filter((key) => key !== 'options')),
    ...(field.options ? { options: field.options.map((option) => pickKeys(option, OPTION_KEYS)) } : {}),
  })),
});

/**
 * One bounded wait (`capy setup --wait`). Sends the next question, waits for the person, and stops at the first thing
 * the agent should see. The lease is held for the whole run and given back at the end, whatever happens.
 */
export async function waitSetupConversation(options: WaitOptions, deps: ConversationSetupDeps): Promise<ConversationOutcome> {
  const bin = binName(deps.devMode === true);
  const identity = await deps.identity();
  if (identity === null) {
    return refusal({ code: ERROR_CODES.AUTH_FAILED, message: `Not signed in on this machine. Run \`${restartCommand(bin)}\` to sign in.`, exitCode: 1, extra: { next_command: restartCommand(bin) } }); // COPY-FLAG
  }
  const picked = pick(deps, identity.userId, options.flow);
  if ('code' in picked) return refusal(picked);
  const id = picked.id;
  const now = deps.now ?? Date.now;
  if (options.cancel === true) {
    // The page hears it from the CLI in an authenticated end (MUST 8), not only from the service.
    try {
      const run = await startRun(deps, picked, 5, now() + 10_000);
      try { await run.end('cancelled', undefined, ERROR_CODES.CONVERSATION_CANCELLED); } finally { await run.release(); }
    } catch {
      await deps.engine.api.cancel(id).catch(() => undefined);
      deps.engine.store.erase(picked.userId, id);
    }
    return { kind: 'done', result: { ok: true, conversation: { flow_id: id, code: ERROR_CODES.CONVERSATION_CANCELLED, state: 'cancelled' } } };
  }
  const note = options.note === undefined ? undefined : cleanNote(options.note);
  if (options.note !== undefined && note === null) {
    return refusal({ code: ERROR_CODES.CONVERSATION_NOTE_INVALID, message: 'A note must be plain text with no links. Nothing was sent.', exitCode: 1, extra: { flow_id: id } }); // COPY-FLAG
  }
  const waitSeconds = Math.max(1, Math.min(MAX_WAIT_SECONDS, Math.floor(options.waitSeconds ?? DEFAULT_WAIT_SECONDS)));
  const deadline = now() + waitSeconds * 1000;
  const stopped = (error: unknown): ConversationOutcome => {
    // The answers as the run last saved them, so a restart carries every answer given in Keep (CAP-957).
    const answers = run?.state.answers ?? picked.answers;
    if (error instanceof ConversationStop) return refusal(stopRefusal(error, bin, id, picked.folder, picked.about, answers));
    // A lost connection: the conversation is still open, so the next step is the same wait.
    const code = (error as { code?: unknown } | null)?.code;
    if (code === ERROR_CODES.NETWORK_ERROR) return refusal(stopRefusal(new ConversationStop(ERROR_CODES.NETWORK_ERROR, false), bin, id, picked.folder, picked.about, answers));
    throw error;
  };
  let run: ConversationRun | undefined;
  try {
    run = await startRun(deps, picked, waitSeconds, deadline);
  } catch (error) {
    return stopped(error);
  }
  // CAP-930: everything this run writes goes to Keep too, sealed and scrubbed, ending with the line the agent gets.
  const capture = deps.capture?.().install();
  const ending: Ending = {};
  let outcome: ConversationOutcome;
  let rethrow: { readonly error: unknown } | null = null;
  try {
    if (capture !== undefined) run.attachOutput(capture);
    if (deps.command !== undefined) capture?.push('stdout', `$ ${deps.command}\n`);
    try {
      outcome = await steps(run, options, deps, deadline, note ?? undefined, ending);
    } catch (error) {
      try {
        outcome = stopped(error);
      } catch (thrown) {
        // setupCommand prints it as refusalFor's refusal: Keep is shown that same line, then it is thrown on as before.
        outcome = refusal(refusalFor(thrown));
        rethrow = { error: thrown };
      }
    }
    // A conversation that is over (ended, expired, refused) has no recovery file left and takes no more records.
    if (capture !== undefined && deps.engine.store.load(run.state.userId, id) !== null) {
      capture.push('stdout', `${outcomeLine(outcome)}\n`);
      try { await run.streamOutput(true); } catch { /* Keep not reachable now: the agent still has the outcome. */ }
    }
    // CAP-980: setup is done here either way; a Keep page that was not told so is said, not dropped.
    if (ending.summary !== undefined && !(await run.end('succeeded', ending.summary)) && outcome.kind === 'done') {
      const conversation = (outcome.result as { conversation?: Readonly<Record<string, unknown>> }).conversation;
      const keepNotTold = stepFailure(ERROR_CODES.CONVERSATION_END_NOT_SENT, STEP_FAILURE_COPY.conversationNotEnded, '', null);
      outcome = { ...outcome, result: { ...outcome.result, conversation: { ...conversation, keep_not_told: keepNotTold } } };
    }
  } finally {
    capture?.uninstall();
    await run.release();
  }
  if (rethrow !== null) throw rethrow.error;
  return outcome;
}

/** CAP-930: the end record waits until the run's last output has gone to Keep, since nothing can follow an end. */
interface Ending { summary?: Readonly<Record<string, unknown>> }

/** The goal a stop belongs to: the one under way, else the first not yet done (the Set up step when all are). */
const stoppedGoal = (goals: readonly Goal[]): string =>
  goals.find((goal) => goal.status === 'started')?.id ?? goals.find((goal) => goal.status === 'pending' || goal.status === 'failed')?.id ?? 'apply';

async function steps(run: ConversationRun, options: WaitOptions, deps: ConversationSetupDeps, deadline: number, note: string | undefined, ending: Ending): Promise<ConversationOutcome> {
  const bin = binName(deps.devMode === true);
  const id = run.state.id;
  const waiting = (extra: Readonly<Record<string, unknown>> = {}): ConversationOutcome => refusal({
    code: ERROR_CODES.CONVERSATION_WAITING,
    message: 'Nothing new from Keep yet. Run `answer.wait` again now: answers given in Keep while no wait runs are kept for the next one.', // COPY-FLAG
    exitCode: 3,
    extra: { flow_id: id, goals: goalList(run.state.goals), answer: { wait: waitCommand(bin, id, run.state.folder) }, ...extra },
  });
  let noteSent: string | undefined;
  // CAP-957: the steps answered in Keep during this wait. The wait goes on through them while it has time.
  const answeredHere: Array<{ readonly step: string; readonly answers: Readonly<Record<string, string>> }> = [];
  const now = deps.now ?? Date.now;
  const stepsDone = (echo: Readonly<Record<string, unknown>>): ConversationOutcome => {
    const last = answeredHere.at(-1)!;
    return refusal({
      code: ERROR_CODES.CONVERSATION_STEP_DONE,
      message: 'The human answered a step in Keep. Show it as done, then run `answer.wait` again at once: the next step is waiting in Keep.', // COPY-FLAG
      exitCode: 3,
      extra: { flow_id: id, step: last.step, answered_in: 'keep', answers: last.answers, steps: answeredHere, goals: goalList(run.state.goals), answer: { wait: waitCommand(bin, id, run.state.folder) }, ...echo },
    });
  };
  // CAP-983 (spec 3o rule 7): Keep was to open it in the pairing tab. Give it 45 seconds, then hand the agent the link.
  const keepOpens = !run.helloDone && run.state.opensInKeep === true;
  const helloBy = keepOpens ? Math.min(deadline, now() + KEEP_OPEN_SECONDS * 1000) : deadline;
  for (;;) {
    if (!run.helloDone) {
      const event = await timedWait('wait.conversation', () => run.next(helloBy));
      if (event.kind === 'timeout' && keepOpens) {
        // From here on the agent holds the link, so this conversation is like any other.
        run.update((s) => ({ ...s, opensInKeep: false }));
        const fingerprint = conversationFingerprint(run.state.k);
        return refusal({
          code: ERROR_CODES.CONVERSATION_NOT_OPENED_IN_KEEP,
          message: 'Keep has not opened setup yet. Show the human this link now, then run `answer.wait` at once and again whenever it exits 3.', // COPY-FLAG
          exitCode: 3,
          extra: {
            flow_id: id,
            elicitation: {
              kind: 'link', url: conversationUrl(deps.keepOrigin, run.state), code: fingerprint, fingerprint, purpose: 'conversation', expires_at: run.state.openBy,
              opens_in_keep: false, instructions: 'Open this link to answer the setup questions in Keep. Keep shows the same fingerprint.', // COPY-FLAG
              answer: { wait: waitCommand(bin, id, run.state.folder) },
            },
            goals: goalList(run.state.goals),
          },
        });
      }
      if (event.kind === 'timeout') return waiting({ opened: false, ...(note !== undefined ? { note_sent: false } : {}) });
      if (event.kind === 'ended') return refusal(stopRefusal(new ConversationStop(endedCode(event, event.outcome === 'expired'), true), bin, id, run.state.folder, run.state.about, run.state.answers));
      continue;
    }
    if (note !== undefined && noteSent === undefined) {
      // A note is refused while a secret turn is open (R7). Setup asks no secret question, so this only guards the rule.
      if (run.state.secretSince !== null) return refusal({ code: ERROR_CODES.CONVERSATION_NOTE_BLOCKED, message: 'A note cannot be sent while Keep is asking for a secret. Nothing was sent.', exitCode: 1, extra: { flow_id: id } }); // COPY-FLAG
      await run.send('turn', { v: 1, turn: { kind: 'note', id: `note-${run.nextNumber}`, text: note } });
      noteSent = note;
    }
    const echo = noteSent === undefined ? {} : { note: noteSent };
    const answers = answersFor(run.state, options.answers);
    const chosen = answers.folder;
    let inChosen: SetupOutcome | null;
    try {
      inChosen = chosen === undefined || chosen === '.' || deps.inFolder === undefined
        ? await deps.setup(answers)
        : await deps.inFolder(chosen, () => deps.setup(answers));
    } catch (error) {
      // CAP-957: an error thrown mid-step is a stop like any other, so Keep hears it too (never only the agent).
      if (error instanceof ConversationStop) throw error;
      inChosen = { kind: 'refusal', refusal: refusalFor(error) };
    }
    if (inChosen === null) {
      // The folder typed in Keep is not one here: say so in Keep, then ask it again.
      await run.send('turn', { v: 1, turn: { kind: 'note', id: `d-${run.nextNumber}`, text: `${chosen} is not a folder in ${run.state.folder}. Choose the folder again.` } }, // COPY-FLAG
        (s) => ({ ...s, pending: null, answered: undefined, answers: Object.fromEntries(Object.entries(s.answers).filter(([field]) => field !== 'folder')), goals: withGoal(s.goals, 'folder', 'pending') }));
      continue;
    }
    const outcome = inChosen;
    if (outcome.kind === 'done') return finished(run, outcome.result, { ...echo, ...(answeredHere.length > 0 ? { steps: answeredHere } : {}) }, ending);
    const reask = REASK[outcome.refusal.code];
    if (reask !== undefined) {
      // Only answers given in Keep are asked again there; a refused answer the agent typed as a flag goes back to the agent.
      const fromKeep = reask.fields.filter((field) => Object.hasOwn(run.state.answers, field) && options.answers[ANSWER_KEYS[field]!] === undefined);
      const own = conversationQuestion(outcome.refusal);
      if (fromKeep.length > 0 && own === null) {
        // A refused answer given in Keep, with no question of its own: Keep says why, the answer is cleared (every other
        // one kept), and setup asks it again with its own question.
        const says = reask.says(run.state.answers);
        await run.send('turn', { v: 1, turn: { kind: 'note', id: `d-${run.nextNumber}`, text: says } },
          (s) => ({ ...s, pending: null, answered: undefined, answers: Object.fromEntries(Object.entries(s.answers).filter(([field]) => !reask.fields.includes(field))) }));
        continue;
      }
      if (fromKeep.length > 0 && own !== null && run.state.pending?.fingerprint !== fingerprintOf(own)) {
        // One that carries its own question (a taken name): Keep says why once, then asks it. The refused answer stays
        // until the new one replaces it, so the reruns in between ask the same question, never a different one.
        await run.send('turn', { v: 1, turn: { kind: 'note', id: `d-${run.nextNumber}`, text: reask.says(run.state.answers) } }, (s) => ({ ...s, pending: null, answered: undefined }));
      }
    }
    const asked = conversationQuestion(outcome.refusal);
    if (asked !== null && asked.fields.some((field) => options.answers[ANSWER_KEYS[field.name]!] !== undefined)) {
      // It asks again for an answer the agent typed as a flag, which would win over any answer given in Keep: it goes
      // back to the agent, with the same wait once it has the human's answer (spec 3m).
      return refusal({ ...outcome.refusal, extra: { ...outcome.refusal.extra, flow_id: id, goals: goalList(run.state.goals), ...echo } });
    }
    const form = asked;
    if (form === null) {
      // CAP-957: a stop Keep can't ask is shown in Keep once, with the CLI's own words, and its step is marked failed. The
      // agent gets it as it is, with the same wait: the conversation stays open, and the next wait carries on from here.
      const goal = stoppedGoal(run.state.goals);
      const key = stopKey(outcome.refusal, goal);
      if (run.state.shownStop !== key) {
        const goals = withGoal(run.state.goals, goal, 'failed');
        await run.send('turn', { v: 1, turn: { kind: 'goal', goal: goals.find((g) => g.id === goal)!, goals } }, (s) => ({ ...s, goals }));
        await run.send('turn', { v: 1, turn: { kind: 'note', id: `d-${run.nextNumber}`, text: keepStopText(outcome.refusal) } }, (s) => ({ ...s, shownStop: key }));
      }
      return refusal({
        ...outcome.refusal,
        extra: { ...outcome.refusal.extra, flow_id: id, goals: goalList(run.state.goals), shown_in_keep: true, answer: { ...(isRecord(outcome.refusal.extra?.answer) ? outcome.refusal.extra.answer : {}), wait: waitCommand(bin, id, run.state.folder) }, ...echo },
      });
    }
    const goal = goalOf(form.fields[0]!.name);
    const fingerprint = fingerprintOf(form);
    if (run.state.pending === null && run.state.answered === fingerprint) return repeated(run, goal, bin, echo);
    if (run.state.pending?.fingerprint !== fingerprint) {
      const goals = withGoal(run.state.goals, goal, 'started');
      await run.send('turn', { v: 1, turn: { kind: 'goal', goal: goals.find((g) => g.id === goal)!, goals } }, (s) => ({ ...s, goals }));
      // The question's id is its own record number, and it is open from the same save that seals it.
      const n = run.nextNumber;
      const questionId = `q-${n}`;
      const pending = { id: questionId, n, goal, fingerprint, kind: 'form' as const, fields: form.fields as unknown as Readonly<Record<string, unknown>>[] };
      await run.send('turn', { v: 1, turn: { kind: 'question', id: questionId, goal, secret: false, elicitation: asTurnElicitation(form), ...(keepFolder(form) !== undefined ? { folder: keepFolder(form) } : {}) } }, (s) => ({ ...s, pending, shownStop: undefined, answered: undefined }));
    }
    const event = await timedWait('wait.conversation', () => run.next(deadline));
    if (event.kind === 'timeout') return answeredHere.length > 0 ? stepsDone(echo) : waiting({ step: goal, ...echo });
    if (event.kind === 'ended') return refusal(stopRefusal(new ConversationStop(endedCode(event, event.outcome === 'expired'), true), bin, id, run.state.folder, run.state.about, run.state.answers));
    if (event.kind !== 'answer') continue;
    let values: Readonly<Record<string, string>>;
    try {
      values = formValues(event.question.fields as unknown as ElicitationField[], event.answer);
    } catch {
      // The page sent an answer that doesn't fit the question: say so in Keep, then ask it again.
      await run.send('turn', { v: 1, turn: { kind: 'note', id: `d-${run.nextNumber}`, text: 'That answer did not fit the question, so it is asked again.' } }, (s) => ({ ...s, pending: null, answered: undefined })); // COPY-FLAG
      continue;
    }
    const answeredGoals = new Set(Object.keys(values).map(goalOf));
    const goals = [...answeredGoals].reduce((all, g) => withGoal(all, g, 'succeeded', { answered: Object.keys(values).filter((field) => goalOf(field) === g) }), run.state.goals);
    run.update((s) => ({ ...s, pending: null, answered: s.pending?.fingerprint, answers: { ...s.answers, ...values }, goals }));
    answeredHere.push({ step: goal, answers: values });
    // With time left, go on to the next step in this same wait: no agent turn per step (CAP-957).
    if (now() + 5_000 < deadline) continue;
    return stepsDone(echo);
  }
}

/**
 * CAP-977: setup asked again the exact form the human just answered. Posting it again would loop (each answer brings the
 * same form back), so it is not posted: its step is failed in Keep with one note, and the agent gets the stop with the
 * same wait. The answers are kept, so the next wait carries on once the cause is fixed.
 */
async function repeated(run: ConversationRun, goal: string, bin: string, echo: Readonly<Record<string, unknown>>): Promise<ConversationOutcome> {
  const refused: Refusal = {
    code: ERROR_CODES.CONVERSATION_STEP_REPEATED,
    message: 'Setup asked the same question again after it was answered, so it was not asked a second time. Your answers are kept. Run `answer.wait` again after updating Capy.', // COPY-FLAG
    exitCode: 1,
  };
  const key = stopKey(refused, goal);
  if (run.state.shownStop !== key) {
    const goals = withGoal(run.state.goals, goal, 'failed');
    await run.send('turn', { v: 1, turn: { kind: 'goal', goal: goals.find((g) => g.id === goal)!, goals } }, (s) => ({ ...s, goals }));
    await run.send('turn', { v: 1, turn: { kind: 'note', id: `d-${run.nextNumber}`, text: keepStopText(refused) } }, (s) => ({ ...s, shownStop: key }));
  }
  return refusal({ ...refused, extra: { flow_id: run.state.id, step: goal, goals: goalList(run.state.goals), shown_in_keep: true, answer: { wait: waitCommand(bin, run.state.id, run.state.folder) }, ...echo } });
}

/** What one sealed record can hold of the end body, in UTF-8 bytes: 64K of base64url is about 48K of padded plaintext. */
export const END_BODY_BUDGET = 44_000;

/**
 * The end record's summary: names and ids only. CAP-968: it carries `setup_summary`, the same summary the agent gets
 * (Detected services, Other, Deployments), which Keep draws with its kit. When the whole end body would not fit one
 * sealed record, `setup_summary` is left out and Keep shows project and branch only.
 */
export function endSummary(result: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const base = {
    org: result.org ?? null, project: result.project ?? null, branch: result.branch ?? null, setup: result.setup ?? null,
    ...(result.discovery ? { discovery: result.discovery } : {}),
  };
  if (!result.summary) return base;
  const full = { ...base, setup_summary: result.summary };
  const bytes = Buffer.byteLength(JSON.stringify({ v: 1, outcome: 'succeeded', summary: full }), 'utf8');
  return bytes <= END_BODY_BUDGET ? full : base;
}

/**
 * The setup finished: every goal gets its outcome, the summary goes to Keep, and the conversation ends. CAP-971: when
 * the result hands the agent its discovery (`discover`), the Summary step stays under way and the conversation stays
 * open until the agent's findings come in (`capy summary --findings`, which ends it with the summary).
 */
async function finished(run: ConversationRun, result: Readonly<Record<string, unknown>>, echo: Readonly<Record<string, unknown>>, ending: Ending): Promise<ConversationOutcome> {
  const summary = endSummary(result);
  const discovering = isRecord(result.discover);
  const answered = (id: string): boolean => (GOALS.find((g) => g.id === id)?.fields ?? []).some((field) => Object.hasOwn(run.state.answers, field));
  const goals = run.state.goals.map((goal): Goal => {
    if (goal.id === 'summary') return { ...goal, status: discovering ? 'started' : 'succeeded' };
    if (goal.id === 'apply') return { ...goal, status: 'succeeded' };
    // A step that stopped and then went through on a later wait is done (CAP-957).
    if (goal.status === 'failed') return { ...goal, status: 'succeeded' };
    if (goal.status !== 'pending' && goal.status !== 'started') return goal;
    // Answered in chat (typed flags) and never asked in Keep: done. Never asked at all: skipped.
    return { ...goal, status: answered(goal.id) ? 'succeeded' : 'skipped' };
  });
  run.update((s) => ({ ...s, goals }));
  // CAP-969: while the agent runs discovery, Keep shows the CLI's own working line for it (only on this turn's goal).
  const summaryGoal = goals.find((g) => g.id === 'summary')!;
  await run.send('turn', { v: 1, turn: { kind: 'goal', goal: discovering ? { ...summaryGoal, working: DISCOVERY_COPY.working } : summaryGoal, goals } });
  if (discovering) return { kind: 'done', result: { ...result, conversation: { flow_id: run.state.id, state: 'discovery', goals: goalList(goals) }, ...echo } };
  // The end goes after this run's last output (waitSetupConversation), so Keep shows the result line before it closes.
  ending.summary = summary;
  return { kind: 'done', result: { ...result, conversation: { flow_id: run.state.id, code: ERROR_CODES.CONVERSATION_DONE, state: 'done', goals: goalList(goals) }, ...echo } };
}

/**
 * CAP-971: the agent's findings are in. The open conversation for this folder whose Summary step is under way gets the
 * summary (CAP-968) and ends. Returns its id, or null when there is none (setup ran in chat, or it already ended).
 */
export async function endWithSummary(deps: Pick<ConversationSetupDeps, 'engine' | 'identity' | 'folder' | 'now'>, ended: Readonly<Record<string, unknown>>): Promise<string | null> {
  const identity = await deps.identity();
  if (identity === null) return null;
  const open = deps.engine.store.list(identity.userId).filter((state) => state.folder === deps.folder && state.goals.some((goal) => goal.id === 'summary' && goal.status === 'started'));
  if (open.length !== 1) return null;
  const now = deps.now ?? Date.now;
  const run = await startRun({ ...deps, setup: async () => { throw new Error('no setup here'); }, keepOrigin: '' } as ConversationSetupDeps, open[0]!, 5, now() + 10_000);
  try {
    const goals = withGoal(run.state.goals, 'summary', 'succeeded');
    run.update((s) => ({ ...s, goals }));
    await run.send('turn', { v: 1, turn: { kind: 'goal', goal: goals.find((g) => g.id === 'summary')!, goals } });
    if (!(await run.end('succeeded', endSummary({ ...ended, setup: 'complete' })))) throw new CapyError(STEP_FAILURE_COPY.conversationNotEnded, ERROR_CODES.CONVERSATION_END_NOT_SENT);
    return run.state.id;
  } finally {
    await run.release();
  }
}

/** The real conversation steps: the signed-in session, this machine's K_local and key file, and the service. */
export async function realConversationDeps(input: {
  readonly devMode: boolean;
  readonly apiUrl?: string;
  readonly setup: (answers: FolderAnswers) => Promise<SetupOutcome>;
}): Promise<ConversationSetupDeps> {
  const { readFileSync, statSync } = await import('fs');
  const { resolve } = await import('path');
  const { AuthService } = await import('../auth/authService');
  const { ServiceClient } = await import('../service/serviceClient');
  const { getOrgKeyPath, readLocalRoot, readSourceTransport } = await import('../config/globalConfig');
  const { parseFilesystemCustodyFile } = await import('../auth/pairing/filesystemCustodyFile');
  const { resolveKeepOrigin } = await import('../config/keepOrigin');
  const { conversationApi } = await import('../conversation/api');
  const { fileRecoveryStore } = await import('../conversation/recovery');
  // Read when first needed, not now: setup may pair this machine in the same run, after these deps are made (run 19).
  let auth: InstanceType<typeof AuthService> | null = null;
  const signedIn = () => (auth ??= new AuthService(input.apiUrl, input.devMode));
  const client = new ServiceClient(input.apiUrl, input.devMode);
  client.setTokenProvider((rejected, refusalCode) => signedIn().getValidToken(rejected, refusalCode));
  const localRoot = (orgId: string, userId: string): Buffer | null => readLocalRoot(orgId, userId);
  // Only a found identity is kept: a miss is looked up again, since pairing can happen between two calls.
  let known: ConversationIdentity | undefined;
  let why: ConversationUnavailableReason = 'not_signed_in';
  return {
    engine: {
      api: conversationApi((method, path, body, headers, timeoutMs) => client.conversationRequest(method, path, body, headers, timeoutMs)),
      store: fileRecoveryStore(localRoot),
      localRoot,
    },
    identity: async () => {
      if (known !== undefined) return known;
      auth = null;
      const result = await signedIn().authenticateSilent();
      const userId = result.success ? result.user_id : undefined;
      const orgId = result.success ? result.organization_id : undefined;
      if (!userId || !orgId) { why = 'not_signed_in'; return null; }
      if (readLocalRoot(orgId, userId) === null) { why = 'no_local_key'; return null; }
      // Recorded beside the keys when they were installed; an older key file may still name it itself.
      const raw = (() => { try { return readFileSync(getOrgKeyPath(orgId, userId), 'utf8'); } catch { return null; } })();
      const transportId = readSourceTransport(orgId, userId) ?? (raw === null ? undefined : parseFilesystemCustodyFile(raw, orgId)?.transportId);
      if (transportId === undefined) { why = 'no_transport_record'; return null; }
      return (known = { userId, orgId, transportId });
    },
    unavailableReason: () => why,
    setup: input.setup,
    keepOrigin: resolveKeepOrigin(),
    folder: process.cwd(),
    inFolder: async (path, step) => {
      const here = process.cwd();
      const target = resolve(here, path);
      if (statSync(target, { throwIfNoEntry: false })?.isDirectory() !== true) return null;
      process.chdir(target);
      try { return await step(); } finally { process.chdir(here); }
    },
    devMode: input.devMode,
    command: [binName(input.devMode), ...process.argv.slice(2)].join(' '),
    capture: () => new OutputCapture(),
  };
}
