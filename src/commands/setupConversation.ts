/**
 * `capy setup` through the Keep conversation (CAP-921, spec 3m "Two-way: how it works" and "Goals and checkpoints").
 *
 * The agent talks to the conversation only through the CLI:
 *   - `capy setup --json`: setup asks its folder questions only in Keep. At its first question it opens a conversation
 *     and returns its link (CONVERSATION_OPEN, exit 3).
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
import { resolve } from 'path';
import { renewalOutage } from '../auth/authService';
import { CapyError, ERROR_CODES } from '../types/index';
import { STEP_FAILURE_COPY, stepFailure } from '../core/stepFailure';
import type { ElicitationField, ElicitationForm } from '../ui/elicitation';
import { conversationFingerprint, conversationUrl, ConversationRun, ConversationStop, openConversation, type EngineDeps } from '../conversation/engine';
import { cleanNote, formValues, type ConfirmElicitation, type Discovered, type Goal, type GoalStatus } from '../conversation/protocol';
import type { ConversationAbout, ConversationState } from '../conversation/recovery';
import { DISCOVERY_COPY } from '../core/discovery/findings';
import { chooseOrg, orgChoiceProblem, type OrgRef } from '../core/initPlan';
import { SETUP_COPY } from '../core/setupCopy';
import { binName } from './binName';
import { setupForm } from './setupForm';
import { refusalJson, settle, type Refusal } from './refusal';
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

export interface ConversationIdentity {
  readonly userId: string;
  readonly orgId: string;
  /** The Transport this machine's keys came from, from its own key file (MUST 3). */
  readonly transportId: string;
}

export type ConversationUnavailableReason = 'not_signed_in' | 'no_transport_record' | 'no_local_key' | 'refused';

const UNAVAILABLE_MESSAGES: Readonly<Record<ConversationUnavailableReason, (bin: string) => string>> = {
  not_signed_in: (bin) => `Keep can't ask the setup questions yet: this machine is not signed in. Run \`${bin} pair --json\`, then run setup again. Never ask them in chat.`, // COPY-FLAG
  no_transport_record: (bin) => `Keep can't ask the setup questions: this machine's keys don't say which Transport they came from, so Keep can't prove it is talking to this machine. Run \`${bin} pair --json\` again, then run setup again. Never ask them in chat.`, // COPY-FLAG
  no_local_key: (bin) => `Keep can't ask the setup questions: this machine has no local key for this organization. Run \`${bin} pair --json\`, then run setup again. Never ask them in chat.`, // COPY-FLAG
  refused: () => 'Keep could not open a conversation for the setup questions. Run setup again in a moment. Never ask them in chat.', // COPY-FLAG
};

/** Setup's questions are asked only in Keep, so a machine that can't hold the conversation stops with the reason. */
function unavailable(question: Refusal, reason: ConversationUnavailableReason, bin: string): ConversationOutcome {
  return refusal({
    code: ERROR_CODES.CONVERSATION_UNAVAILABLE,
    message: UNAVAILABLE_MESSAGES[reason](bin),
    exitCode: 1,
    extra: { conversation_unavailable: { reason, asked_as: question.code } },
  });
}

/** The signed-in person's organizations: all of them, and those this machine holds keys for (it was paired into them). */
export interface SignedInOrganizations {
  readonly userId: string;
  readonly all: readonly OrgRef[];
  readonly paired: readonly OrgRef[];
}

export interface ConversationSetupDeps {
  readonly engine: EngineDeps;
  /** Who is signed in, in `orgId` when given, or null when nobody is or the keys name no Transport. */
  readonly identity: (orgId?: string) => Promise<ConversationIdentity | null>;
  /** The organizations a conversation can be opened for, or null when nobody is signed in. Without it, `identity` decides. */
  readonly organizations?: () => Promise<SignedInOrganizations | null>;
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
  /** What the Discover step found in the current folder (names and catalog ids only), before anything is saved. */
  readonly discover?: () => Promise<Discovered>;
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
 * The elicitation field each setup answer comes from, and the flag it becomes. The org is not one: the conversation is
 * bound to the organization this machine is paired into before it opens (`organizationFor`).
 */
const ANSWER_KEYS: Readonly<Record<string, keyof FolderAnswers>> = {
  folder: 'folder', choice: 'choice', discover: 'discoverAnswer', deployments: 'deploymentsAnswer', project: 'project', name: 'name', branch: 'branch',
  protected: 'protectedAnswer', share: 'shareAnswer', encrypt: 'encryptAnswer', run_scripts: 'runScriptsAnswer', manage: 'manageAnswer',
};

/** The setup goals, in order (Vincent, 2026-12-15), and which question fields belong to each. */
const GOAL_NAMES = SETUP_COPY.conversation.goals;
const GOALS: ReadonlyArray<{ readonly id: string; readonly name: string; readonly fields: readonly string[] }> = [
  { id: 'folder', name: GOAL_NAMES.folder, fields: ['folder'] },
  { id: 'discover', name: GOAL_NAMES.discover, fields: ['manage'] },
  { id: 'setup', name: GOAL_NAMES.setup, fields: ['name', 'branch', 'share', 'run_scripts', 'choice', 'discover', 'deployments', 'project', 'protected', 'encrypt'] },
  { id: 'summary', name: GOAL_NAMES.summary, fields: [] },
];
const goalOf = (field: string): string => GOALS.find((goal) => goal.fields.includes(field))?.id ?? 'setup';

/** The goals as the conversation opens. Only the folder can be done already, when it was typed as a flag. */
const initialGoals = (typed: Readonly<Record<string, string>>, first: string): readonly Goal[] =>
  GOALS.map(({ id, name }) => ({ id, name, status: id === 'folder' && first !== 'folder' && Object.hasOwn(typed, 'folder') ? 'succeeded' : 'pending' }));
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

/** A setup question that opens a conversation: one Keep asks, or the organization, which the pairing answers. */
export function setupQuestion(r: Refusal): ElicitationForm | null {
  const elicitation = r.extra?.elicitation;
  const asksOrg = isForm(elicitation) && elicitation.fields.some((field) => field.name === 'org')
    && elicitation.fields.every((field) => field.name === 'org' || Object.hasOwn(ANSWER_KEYS, field.name));
  return asksOrg ? elicitation : conversationQuestion(r);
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
  return `${said} Your answers are kept. Your agent tells you what to do next, and this flow continues from here.`; // COPY-FLAG
}
/** CAP-981: a stop is "already shown" by its `code` and step, never by its message. */
const stopKey = (r: Pick<Refusal, 'code'>, step: string): string => `${r.code}:${step}`;

const refusal = (r: Refusal): ConversationOutcome => ({ kind: 'refusal', refusal: r });
const shellQuote = (value: string): string => (/^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
/** The wait names the folder too, so it finds the conversation from wherever the agent runs it (run 19). */
/** Starting again in Keep: plain `capy setup`, with the agent's title and description kept so the new one is described too. */
export const restartCommand = (bin: string, about?: ConversationAbout, answers: Readonly<Record<string, string>> = {}): string => `${bin} setup${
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

/** The answers the conversation holds, as flags, with this run's typed ones winning. The organization is always its own. */
function answersFor(state: ConversationState, typed: FolderAnswers): FolderAnswers {
  const fromKeep = Object.fromEntries(Object.entries(state.answers).flatMap(([field, value]) => {
    const key = ANSWER_KEYS[field];
    return key ? [[key, value]] : [];
  })) as FolderAnswers;
  const typedOnly = Object.fromEntries(Object.entries(typed).filter(([, value]) => value !== undefined)) as FolderAnswers;
  return { ...fromKeep, ...typedOnly, org: state.orgId };
}

/** The agent's title and description as the conversation keeps them: plain text like a note, or left out. */
export function aboutOf(intent: { readonly title?: string; readonly description?: string } | undefined): ConversationAbout | undefined {
  const title = intent?.title === undefined ? null : cleanNote(intent.title);
  const description = intent?.description === undefined ? null : cleanNote(intent.description);
  if (title === null && description === null) return undefined;
  return { ...(title !== null ? { title: [...title.replace(/\n+/g, ' ')].slice(0, MAX_TITLE_CHARS).join('') } : {}), ...(description !== null ? { description: [...description].slice(0, MAX_DESCRIPTION_CHARS).join('') } : {}) };
}
const MAX_TITLE_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 600;

type OrganizationPick = { readonly kind: 'org'; readonly id?: string } | { readonly kind: 'stop'; readonly refusal: Refusal };

/**
 * The organization the conversation is for: the one typed, the one of a conversation already open for this folder, or
 * the one this machine is paired into. Asked in chat, alone, only when the machine is paired into several.
 */
async function organizationFor(question: Refusal, deps: ConversationSetupDeps, answers: FolderAnswers): Promise<OrganizationPick> {
  const account = (await deps.organizations?.()) ?? null;
  if (account === null) return { kind: 'org' };
  if (answers.org === undefined) {
    const open = deps.engine.store.list(account.userId).find((state) => state.folder === deps.folder && state.purpose === 'setup');
    if (open !== undefined) return { kind: 'org', id: open.orgId };
  }
  const orgs = answers.org === undefined ? account.paired : account.all;
  const choice = chooseOrg(orgs, answers.org);
  if (choice.kind === 'picked') return { kind: 'org', id: choice.org.id };
  // Paired into none: `identity` says what is missing.
  if (choice.kind === 'none') return { kind: 'org' };
  if (choice.kind !== 'ask') {
    const problem = orgChoiceProblem(choice, orgs);
    return { kind: 'stop', refusal: { ...problem, exitCode: 1 } };
  }
  const variables = (question.extra?.elicitation as ElicitationForm | undefined)?.details?.variables;
  const elicitation = setupForm({ orgChoices: choice.orgs, answers, variables: typeof variables === 'number' ? variables : 0, devMode: deps.devMode, folder: deps.folder });
  return { kind: 'stop', refusal: { ...question, extra: { elicitation } } };
}

/**
 * At setup's first folder question, opens a conversation and hands back its link. When this machine can't hold one
 * (nobody signed in, or keys that name no Transport), it says why and asks nothing in chat.
 */
export async function openSetupConversation(question: Refusal, deps: ConversationSetupDeps, answers: FolderAnswers, intent?: { readonly title?: string; readonly description?: string }): Promise<ConversationOutcome> {
  const asked = setupQuestion(question);
  if (asked === null) return refusal(question);
  const bin = binName(deps.devMode === true);
  const organization = await organizationFor(question, deps, answers);
  if (organization.kind === 'stop') return refusal(organization.refusal);
  const identity = await deps.identity(organization.id);
  if (identity === null) return unavailable(question, deps.unavailableReason?.() ?? 'not_signed_in', bin);
  // CAP-957: a conversation already open for this folder is resumed, never a second one opened beside it (a restarted
  // agent, or one that ran setup again). Its link and wait come back as they were; the wait carries on from its answers.
  const open = deps.engine.store.list(identity.userId).filter((state) => state.folder === deps.folder && state.orgId === identity.orgId && state.purpose === 'setup');
  if (open.length > 0) return linkRefusal(open[0]!, open[0]!.goals, deps, bin, true);
  const typed = Object.fromEntries(Object.entries({
    // Setup already runs in the folder a typed `--folder` named, so the conversation's own folder is it.
    folder: answers.folder === undefined ? undefined : '.', choice: answers.choice, discover: answers.discoverAnswer, deployments: answers.deploymentsAnswer, project: answers.project, name: answers.name, branch: answers.branch,
    protected: answers.protectedAnswer, share: answers.shareAnswer, encrypt: answers.encryptAnswer, run_scripts: answers.runScriptsAnswer,
  }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const about = aboutOf(intent);
  const state = await openedOrStop(() => openConversation(deps.engine, { ...identity, projectId: null, purpose: 'setup', folder: deps.folder, answers: typed, ...(about ? { about } : {}) }));
  // The service would not open one we can trust (no K_local, or deadlines that are not dates).
  if (state instanceof ConversationStop) return unavailable(question, state.code === ERROR_CODES.CONVERSATION_LOCAL_KEY_MISSING ? 'no_local_key' : 'refused', bin);
  const goals = initialGoals(typed, goalOf(asked.fields[0]!.name));
  const opened = linkRefusal(state, goals, deps, bin, false);
  // CAP-930: the run that opened the conversation is run 1. Its output waits, scrubbed, until the page says hello.
  const printed = `${deps.command !== undefined ? `$ ${deps.command}\n` : ''}${outcomeLine(opened)}\n`;
  const pendingOutput = deps.capture === undefined ? [] : pieces({ stream: 'stdout', text: scrubbedOutput(printed) }).map((chunk) => ({ ...chunk, run: 1 }));
  deps.engine.store.save({ ...state, goals, ...(pendingOutput.length > 0 ? { runs: 1, pendingOutput } : {}) });
  return opened;
}

/** The opened conversation, or the ConversationStop the service answered with; anything else is thrown. */
async function openedOrStop(open: () => Promise<ConversationState>): Promise<ConversationState | ConversationStop> {
  try {
    return await open();
  } catch (error) {
    if (error instanceof ConversationStop) return error;
    throw error;
  }
}

/** The conversation's link, as the agent shows it (CONVERSATION_OPEN, exit 3). */
function linkRefusal(state: ConversationState, goals: readonly Goal[], deps: ConversationSetupDeps, bin: string, resumed: boolean): ConversationOutcome {
  const fingerprint = conversationFingerprint(state.k);
  // CAP-983 (spec 3o): the tab that approved pairing is waiting and opens this conversation itself. The link is still shown (Vincent, 2026-12-02).
  const opensInKeep = !resumed && state.opensInKeep === true;
  return refusal({
    code: ERROR_CODES.CONVERSATION_OPEN,
    message: resumed
      ? 'Setup for this folder is already open in Keep, so it carries on there. Show the human the link again, then run `answer.wait` at once and again whenever it exits 3.' // COPY-FLAG
      : opensInKeep
        ? 'Keep is opening setup by itself in the tab where the human approved pairing. Still show the human the link, in case that tab is closed, then run `answer.wait` at once and again whenever it exits 3.' // COPY-FLAG
        : 'Setup continues in Keep. Show the human the link, then run `answer.wait` at once and again whenever it exits 3.', // COPY-FLAG
    exitCode: 3,
    extra: {
      flow_id: state.id,
      elicitation: {
        kind: 'link',
        url: conversationUrl(deps.keepOrigin, state, deps.engine.localRoot),
        code: fingerprint,
        fingerprint,
        purpose: 'conversation',
        expires_at: state.openBy,
        opens_in_keep: opensInKeep,
        instructions: opensInKeep
          ? 'Keep opens this by itself in the tab where the human approved pairing. If it does not, open this link to answer the setup questions in Keep. Keep shows the same fingerprint.' // COPY-FLAG
          : 'Open this link to answer the setup questions in Keep. Keep shows the same fingerprint.', // COPY-FLAG
        answer: { wait: waitCommand(bin, state.id, state.folder) },
      },
      preview: { title: 'To set up Capy, choose…', steps: goals.map((goal) => goal.name), action: 'Open Capy to answer' }, // COPY-FLAG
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
  const notSignedIn = refusal({ code: ERROR_CODES.AUTH_FAILED, message: `Not signed in on this machine. Run \`${restartCommand(bin)}\` to sign in.`, exitCode: 1, extra: { next_command: restartCommand(bin) } }); // COPY-FLAG
  if (identity === null) return notSignedIn;
  const picked = pick(deps, identity.userId, options.flow);
  if ('code' in picked) return refusal(picked);
  // The person may be in several organizations: everything this run sends is for the conversation's own.
  if (picked.orgId !== identity.orgId && await deps.identity(picked.orgId) === null) return notSignedIn;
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
  if (picked.purpose !== 'setup') {
    return refusal({ code: ERROR_CODES.CONVERSATION_UNAVAILABLE, message: 'Continue this request with the add or edit process that opened it.', exitCode: 1, extra: { flow_id: id } });
  }
  const note = options.note === undefined ? undefined : cleanNote(options.note);
  if (options.note !== undefined && note === null) {
    return refusal({ code: ERROR_CODES.CONVERSATION_NOTE_INVALID, message: 'A note must be plain text with no links. Nothing was sent.', exitCode: 1, extra: { flow_id: id } }); // COPY-FLAG
  }
  const waitSeconds = Math.max(1, Math.min(MAX_WAIT_SECONDS, Math.floor(options.waitSeconds ?? DEFAULT_WAIT_SECONDS)));
  const deadline = now() + waitSeconds * 1000;
  const stopped = (error: unknown, answers: Readonly<Record<string, string>>): ConversationOutcome => {
    if (error instanceof ConversationStop) return refusal(stopRefusal(error, bin, id, picked.folder, picked.about, answers));
    // A lost connection: the conversation is still open, so the next step is the same wait.
    const code = (error as { code?: unknown } | null)?.code;
    if (code === ERROR_CODES.NETWORK_ERROR) return refusal(stopRefusal(new ConversationStop(ERROR_CODES.NETWORK_ERROR, false), bin, id, picked.folder, picked.about, answers));
    throw error;
  };
  const started = await settle(() => startRun(deps, picked, waitSeconds, deadline));
  if (!started.ok) return stopped(started.error, picked.answers);
  const run = started.value;
  // The answers as the run last saved them, so a restart carries every answer given in Keep (CAP-957).
  const ran = await runCaptured(run, deps, () => steps(run, options, deps, deadline, note ?? undefined), (error) => stopped(error, run.state.answers));
  if (ran.rethrow !== undefined) throw ran.rethrow.error;
  return ran.outcome;
}

/** What a run came to. `endSummary` ends the conversation, after the run's last output, since nothing can follow an end. */
interface Ran {
  readonly outcome: ConversationOutcome;
  readonly endSummary?: Readonly<Record<string, unknown>>;
  /** setupCommand prints it as refusalFor's refusal: Keep is shown that same line, then it is thrown on as before. */
  readonly rethrow?: { readonly error: unknown };
}

/** CAP-930: everything the run writes goes to Keep too, sealed and scrubbed, ending with the line the agent gets. */
async function runCaptured(run: ConversationRun, deps: ConversationSetupDeps, work: () => Promise<Ran>, stopped: (error: unknown) => ConversationOutcome): Promise<Ran> {
  const capture = deps.capture?.().install();
  try {
    if (capture !== undefined) run.attachOutput(capture);
    if (deps.command !== undefined) capture?.push('stdout', `$ ${deps.command}\n`);
    const worked = await settle(work);
    const ran = worked.ok ? worked.value : await stoppedRun(worked.error, stopped);
    // A conversation that is over (ended, expired, refused) has no recovery file left and takes no more records.
    if (capture !== undefined && deps.engine.store.load(run.state.userId, run.state.id) !== null) {
      capture.push('stdout', `${outcomeLine(ran.outcome)}\n`);
      try { await run.streamOutput(true); } catch { /* Keep not reachable now: the agent still has the outcome. */ }
    }
    // CAP-980: setup is done here either way; a Keep page that was not told so is said, not dropped.
    if (ran.endSummary !== undefined && !(await run.end('succeeded', ran.endSummary)) && ran.outcome.kind === 'done') {
      const conversation = (ran.outcome.result as { conversation?: Readonly<Record<string, unknown>> }).conversation;
      const keepNotTold = stepFailure(ERROR_CODES.CONVERSATION_END_NOT_SENT, STEP_FAILURE_COPY.conversationNotEnded, '', null);
      return { ...ran, outcome: { ...ran.outcome, result: { ...ran.outcome.result, conversation: { ...conversation, keep_not_told: keepNotTold } } } };
    }
    return ran;
  } finally {
    capture?.uninstall();
    await run.release();
  }
}

async function stoppedRun(error: unknown, stopped: (error: unknown) => ConversationOutcome): Promise<Ran> {
  const known = await settle(async () => stopped(error));
  return known.ok ? { outcome: known.value } : { outcome: refusal(refusalFor(known.error)), rethrow: { error: known.error } };
}

/** The goal a stop belongs to: the one under way, else the first not yet done (the Set up step when all are). */
const stoppedGoal = (goals: readonly Goal[]): string =>
  goals.find((goal) => goal.status === 'started')?.id ?? goals.find((goal) => goal.status === 'pending' || goal.status === 'failed')?.id ?? 'setup';

/** What this wait has done so far: the note it sent, and the steps answered in Keep (CAP-957). */
interface Progress {
  readonly noteSent?: string;
  readonly answered: ReadonlyArray<{ readonly step: string; readonly answers: Readonly<Record<string, string>> }>;
}
type Turned = { readonly ran: Ran } | { readonly next: Progress };

interface StepContext {
  readonly run: ConversationRun;
  readonly options: WaitOptions;
  readonly deps: ConversationSetupDeps;
  readonly deadline: number;
  readonly note: string | undefined;
  readonly bin: string;
}

const stop = (outcome: ConversationOutcome): Turned => ({ ran: { outcome } });
const echoOf = (progress: Progress): Readonly<Record<string, unknown>> => (progress.noteSent === undefined ? {} : { note: progress.noteSent });
const waitFor = ({ run, bin }: StepContext): string => waitCommand(bin, run.state.id, run.state.folder);
const without = (answers: Readonly<Record<string, string>>, fields: readonly string[]): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(answers).filter(([field]) => !fields.includes(field)));

/** The wait goes on through the steps answered in Keep while it has time, so no agent turn is spent per step. */
async function steps(run: ConversationRun, options: WaitOptions, deps: ConversationSetupDeps, deadline: number, note: string | undefined): Promise<Ran> {
  const ctx: StepContext = { run, options, deps, deadline, note, bin: binName(deps.devMode === true) };
  const go = async (progress: Progress): Promise<Ran> => {
    const turned = await oneStep(ctx, progress);
    return 'ran' in turned ? turned.ran : go(turned.next);
  };
  return go({ answered: [] });
}

const waiting = (ctx: StepContext, extra: Readonly<Record<string, unknown>> = {}): ConversationOutcome => refusal({
  code: ERROR_CODES.CONVERSATION_WAITING,
  message: 'Nothing new from Keep yet. Run `answer.wait` again now: answers given in Keep while no wait runs are kept for the next one.', // COPY-FLAG
  exitCode: 3,
  extra: { flow_id: ctx.run.state.id, goals: goalList(ctx.run.state.goals), answer: { wait: waitFor(ctx) }, ...extra },
});

const stepsDone = (ctx: StepContext, progress: Progress): ConversationOutcome => {
  const last = progress.answered.at(-1)!;
  return refusal({
    code: ERROR_CODES.CONVERSATION_STEP_DONE,
    message: 'The human answered a step in Keep. Show it as done, then run `answer.wait` again at once: the next step is waiting in Keep.', // COPY-FLAG
    exitCode: 3,
    extra: { flow_id: ctx.run.state.id, step: last.step, answered_in: 'keep', answers: last.answers, steps: progress.answered, goals: goalList(ctx.run.state.goals), answer: { wait: waitFor(ctx) }, ...echoOf(progress) },
  });
};

const endedStop = ({ run, bin }: StepContext, event: { readonly outcome: string; readonly code?: string }): Turned =>
  stop(refusal(stopRefusal(new ConversationStop(endedCode(event, event.outcome === 'expired'), true), bin, run.state.id, run.state.folder, run.state.about, run.state.answers)));

const sayInKeep = (run: ConversationRun, text: string, change: (s: ConversationState) => ConversationState): Promise<number> =>
  run.send('turn', { v: 1, turn: { kind: 'note', id: `d-${run.nextNumber}`, text } }, change);

async function oneStep(ctx: StepContext, progress: Progress): Promise<Turned> {
  const { run, options, deps, deadline, note } = ctx;
  if (!run.helloDone) {
    const event = await timedWait('wait.conversation', () => run.next(deadline));
    if (event.kind === 'timeout') return stop(waiting(ctx, { opened: false, ...(note !== undefined ? { note_sent: false } : {}) }));
    return event.kind === 'ended' ? endedStop(ctx, event) : { next: progress };
  }
  if (note !== undefined && progress.noteSent === undefined) {
    // A note is refused while a secret turn is open (R7). Setup asks no secret question, so this only guards the rule.
    if (run.state.secretSince !== null) return stop(refusal({ code: ERROR_CODES.CONVERSATION_NOTE_BLOCKED, message: 'A note cannot be sent while Keep is asking for a secret. Nothing was sent.', exitCode: 1, extra: { flow_id: run.state.id } })); // COPY-FLAG
    await run.send('turn', { v: 1, turn: { kind: 'note', id: `note-${run.nextNumber}`, text: note } });
    return { next: { ...progress, noteSent: note } };
  }
  const answers = answersFor(run.state, options.answers);
  const chosen = answers.folder;
  const inChosen = <T>(work: () => Promise<T>): Promise<T | null> =>
    chosen === undefined || chosen === '.' || deps.inFolder === undefined ? work() : deps.inFolder(chosen, work);
  // Once the folder is chosen, Discover shows what it found there and asks how to proceed. Nothing is saved or sent
  // until the yes; the no goes back to the folder question.
  const discover = chosen !== undefined && answers.manageAnswer === undefined ? deps.discover : undefined;
  const stepped = await settle<Discovered | SetupOutcome | null>(() => (discover === undefined ? inChosen(() => deps.setup(answers)) : inChosen(discover)));
  // CAP-957: an error thrown mid-step is a stop like any other, so Keep hears it too (never only the agent).
  if (!stepped.ok) {
    if (stepped.error instanceof ConversationStop) throw stepped.error;
    return refused(ctx, progress, refusalFor(stepped.error));
  }
  if (stepped.value === null) {
    // The folder typed in Keep is not one here: say so in Keep, then ask it again.
    await sayInKeep(run, `${chosen} is not a folder in ${run.state.folder}. Choose the folder again.`, // COPY-FLAG
      (s) => ({ ...s, pending: null, answered: undefined, answers: without(s.answers, ['folder']), goals: withGoal(s.goals, 'folder', 'pending') }));
    return { next: progress };
  }
  if (!('kind' in stepped.value)) return askDiscover(ctx, progress, stepped.value);
  if (stepped.value.kind === 'refusal') return refused(ctx, progress, stepped.value.refusal);
  return { ran: await finished(run, stepped.value.result, { ...echoOf(progress), ...(progress.answered.length > 0 ? { steps: progress.answered } : {}) }) };
}

/** Waits for the answer to the open question and hands it to `use`; a timeout or an end is the run's outcome. */
async function answerTo(ctx: StepContext, progress: Progress, goal: string, use: (event: AnswerEvent) => Promise<Turned>): Promise<Turned> {
  const event = await timedWait('wait.conversation', () => ctx.run.next(ctx.deadline));
  if (event.kind === 'timeout') return stop(progress.answered.length > 0 ? stepsDone(ctx, progress) : waiting(ctx, { step: goal, ...echoOf(progress) }));
  if (event.kind === 'ended') return endedStop(ctx, event);
  return event.kind === 'answer' ? use(event) : { next: progress };
}
type AnswerEvent = Extract<Awaited<ReturnType<ConversationRun['next']>>, { readonly kind: 'answer' }>;

/** The page sent an answer that doesn't fit the question: say so in Keep, then ask it again. */
async function askAgain(run: ConversationRun, progress: Progress): Promise<Turned> {
  await sayInKeep(run, 'That answer did not fit the question, so it is asked again.', (s) => ({ ...s, pending: null, answered: undefined })); // COPY-FLAG
  return { next: progress };
}

/** With time left, go on to the next step in this same wait: no agent turn per step (CAP-957). */
function answeredStep(ctx: StepContext, progress: Progress, step: string, answers: Readonly<Record<string, string>>): Turned {
  const next: Progress = { ...progress, answered: [...progress.answered, { step, answers }] };
  return (ctx.deps.now ?? Date.now)() + 5_000 < ctx.deadline ? { next } : stop(stepsDone(ctx, next));
}

/** The Discover step: what was found, then "Setup Capy in Folder" or "Choose another folder". */
async function askDiscover(ctx: StepContext, progress: Progress, card: Discovered): Promise<Turned> {
  const { run } = ctx;
  const words = SETUP_COPY.conversation.discover;
  const fingerprint = createHash('sha256').update(JSON.stringify(['confirm', 'manage', words.question, card])).digest('hex').slice(0, 32);
  if (run.state.pending?.fingerprint !== fingerprint) {
    const goals = withGoal(run.state.goals, 'discover', 'started');
    await run.send('turn', { v: 1, turn: { kind: 'goal', goal: { ...goals.find((g) => g.id === 'discover')!, working: DISCOVERY_COPY.working }, goals } }, (s) => ({ ...s, goals }));
    await run.send('turn', { v: 1, turn: { kind: 'discovery', id: `d-${run.nextNumber}`, goal: 'discover', discovery: card } });
    const n = run.nextNumber;
    const elicitation: ConfirmElicitation = { kind: 'confirm', question: words.question, details: {}, approve: words.approve, decline: words.decline };
    await run.send('turn', { v: 1, turn: { kind: 'question', id: `q-${n}`, goal: 'discover', secret: false, elicitation } },
      (s) => ({ ...s, pending: { id: `q-${n}`, n, goal: 'discover', fingerprint, kind: 'confirm', fields: [{ name: 'manage' }] }, shownStop: undefined, answered: undefined }));
  }
  return answerTo(ctx, progress, 'discover', async (event) => {
    if (!('yes' in event.answer)) return askAgain(run, progress);
    const yes = event.answer.yes;
    run.update((s) => ({
      ...s, pending: null, answered: undefined,
      goals: yes ? withGoal(s.goals, 'discover', 'succeeded', { answered: ['manage'] }) : withGoal(withGoal(s.goals, 'discover', 'pending'), 'folder', 'pending'),
      answers: yes ? { ...s.answers, manage: 'yes' } : without(s.answers, ['folder', 'manage']),
    }));
    return answeredStep(ctx, progress, 'discover', { manage: yes ? 'yes' : 'no' });
  });
}

/** A setup step that stopped: a question Keep asks, an answer asked again, or a stop shown in Keep and handed to the agent. */
async function refused(ctx: StepContext, progress: Progress, stopAt: Refusal): Promise<Turned> {
  const { run, options, bin } = ctx;
  const id = run.state.id;
  const typed = (field: string): boolean => options.answers[ANSWER_KEYS[field]!] !== undefined;
  const form = conversationQuestion(stopAt);
  const reask = REASK[stopAt.code];
  // Only answers given in Keep are asked again there; a refused answer the agent typed as a flag goes back to the agent.
  if (reask !== undefined && reask.fields.some((field) => Object.hasOwn(run.state.answers, field) && !typed(field))) {
    if (form === null) {
      // A refused answer given in Keep, with no question of its own: Keep says why, the answer is cleared (every other
      // one kept), and setup asks it again with its own question.
      await sayInKeep(run, reask.says(run.state.answers), (s) => ({ ...s, pending: null, answered: undefined, answers: without(s.answers, reask.fields) }));
      return { next: progress };
    }
    if (run.state.pending?.fingerprint !== fingerprintOf(form)) {
      // One that carries its own question (a taken name): Keep says why once, then asks it. The refused answer stays
      // until the new one replaces it, so the reruns in between ask the same question, never a different one.
      await sayInKeep(run, reask.says(run.state.answers), (s) => ({ ...s, pending: null, answered: undefined }));
    }
  }
  if (form === null) return stoppedInKeep(ctx, progress, stopAt);
  if (form.fields.some((field) => typed(field.name))) {
    // It asks again for an answer the agent typed as a flag, which would win over any answer given in Keep: it goes
    // back to the agent, with the same wait once it has the human's answer (spec 3m).
    return stop(refusal({ ...stopAt, extra: { ...stopAt.extra, flow_id: id, goals: goalList(run.state.goals), ...echoOf(progress) } }));
  }
  const goal = goalOf(form.fields[0]!.name);
  const fingerprint = fingerprintOf(form);
  if (run.state.pending === null && run.state.answered === fingerprint) return stop(await repeated(run, goal, bin, echoOf(progress)));
  if (run.state.pending?.fingerprint !== fingerprint) {
    const goals = withGoal(run.state.goals, goal, 'started');
    await run.send('turn', { v: 1, turn: { kind: 'goal', goal: goals.find((g) => g.id === goal)!, goals } }, (s) => ({ ...s, goals }));
    // The question's id is its own record number, and it is open from the same save that seals it.
    const n = run.nextNumber;
    const pending = { id: `q-${n}`, n, goal, fingerprint, kind: 'form' as const, fields: form.fields as unknown as Readonly<Record<string, unknown>>[] };
    await run.send('turn', { v: 1, turn: { kind: 'question', id: pending.id, goal, secret: false, elicitation: asTurnElicitation(form), ...(keepFolder(form) !== undefined ? { folder: keepFolder(form) } : {}) } }, (s) => ({ ...s, pending, shownStop: undefined, answered: undefined }));
  }
  return answerTo(ctx, progress, goal, async (event) => {
    const given = await settle(async () => formValues(event.question.fields as unknown as ElicitationField[], event.answer));
    if (!given.ok) return askAgain(run, progress);
    const values = given.value;
    const goals = [...new Set(Object.keys(values).map(goalOf))].reduce((all, g) => withGoal(all, g, 'succeeded', { answered: Object.keys(values).filter((field) => goalOf(field) === g) }), run.state.goals);
    run.update((s) => ({ ...s, pending: null, answered: s.pending?.fingerprint, answers: { ...s.answers, ...values }, goals }));
    return answeredStep(ctx, progress, goal, values);
  });
}

/**
 * CAP-957: a stop Keep can't ask is shown in Keep once, with the CLI's own words, and its step is marked failed. The
 * agent gets it as it is, with the same wait: the conversation stays open, and the next wait carries on from here.
 */
async function stoppedInKeep(ctx: StepContext, progress: Progress, stopAt: Refusal): Promise<Turned> {
  const { run } = ctx;
  const goal = stoppedGoal(run.state.goals);
  const key = stopKey(stopAt, goal);
  if (run.state.shownStop !== key) {
    const goals = withGoal(run.state.goals, goal, 'failed');
    await run.send('turn', { v: 1, turn: { kind: 'goal', goal: goals.find((g) => g.id === goal)!, goals } }, (s) => ({ ...s, goals }));
    await sayInKeep(run, keepStopText(stopAt), (s) => ({ ...s, shownStop: key }));
  }
  return stop(refusal({
    ...stopAt,
    extra: { ...stopAt.extra, flow_id: run.state.id, goals: goalList(run.state.goals), shown_in_keep: true, answer: { ...(isRecord(stopAt.extra?.answer) ? stopAt.extra.answer : {}), wait: waitFor(ctx) }, ...echoOf(progress) },
  }));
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
  // The files this run changed go with the summary Keep draws.
  const full = { ...base, setup_summary: isRecord(result.summary) && Array.isArray(result.files_changed) ? { ...result.summary, files: result.files_changed } : result.summary };
  const bytes = Buffer.byteLength(JSON.stringify({ v: 1, outcome: 'succeeded', summary: full }), 'utf8');
  return bytes <= END_BODY_BUDGET ? full : base;
}

/**
 * The setup finished: every goal gets its outcome, the summary goes to Keep, and the conversation ends. CAP-971: when
 * the result hands the agent its discovery (`discover`), the Summary step stays under way and the conversation stays
 * open until the agent's findings come in (`capy summary --findings`, which ends it with the summary).
 */
async function finished(run: ConversationRun, result: Readonly<Record<string, unknown>>, echo: Readonly<Record<string, unknown>>): Promise<Ran> {
  const summary = endSummary(result);
  const discovering = isRecord(result.discover);
  const answered = (id: string): boolean => (GOALS.find((g) => g.id === id)?.fields ?? []).some((field) => Object.hasOwn(run.state.answers, field));
  const goals = run.state.goals.map((goal): Goal => {
    if (goal.id === 'summary') return { ...goal, status: discovering ? 'started' : 'succeeded' };
    if (goal.id === 'setup') return { ...goal, status: 'succeeded' };
    // A step that stopped and then went through on a later wait is done (CAP-957).
    if (goal.status === 'failed') return { ...goal, status: 'succeeded' };
    if (goal.status !== 'pending' && goal.status !== 'started') return goal;
    // Answered in chat (typed flags) and never asked in Keep: done. Never asked at all: skipped.
    return { ...goal, status: answered(goal.id) ? 'succeeded' : 'skipped' };
  });
  run.update((s) => ({ ...s, goals, ...(discovering && Array.isArray(result.files_changed) ? { filesChanged: result.files_changed } : {}) }));
  // CAP-969: while the agent runs discovery, Keep shows the CLI's own working line for it (only on this turn's goal).
  const summaryGoal = goals.find((g) => g.id === 'summary')!;
  await run.send('turn', { v: 1, turn: { kind: 'goal', goal: discovering ? { ...summaryGoal, working: DISCOVERY_COPY.working } : summaryGoal, goals } });
  if (discovering) return { outcome: { kind: 'done', result: { ...result, conversation: { flow_id: run.state.id, state: 'discovery', goals: goalList(goals) }, ...echo } } };
  // The end goes after this run's last output (runCaptured), so Keep shows the result line before it closes.
  return { outcome: { kind: 'done', result: { ...result, conversation: { flow_id: run.state.id, code: ERROR_CODES.CONVERSATION_DONE, state: 'done', goals: goalList(goals) }, ...echo } }, endSummary: summary };
}

/**
 * CAP-971: the agent's findings are in. The open conversation for this folder whose Summary step is under way gets the
 * summary (CAP-968) and ends. Returns its id, or null when there is none (setup ran in chat, or it already ended).
 */
export async function endWithSummary(deps: Pick<ConversationSetupDeps, 'engine' | 'identity' | 'folder' | 'now'>, ended: Readonly<Record<string, unknown>>): Promise<string | null> {
  const identity = await deps.identity();
  if (identity === null) return null;
  const open = deps.engine.store.list(identity.userId).filter((state) => resolve(state.folder, state.answers.folder ?? '.') === deps.folder && state.goals.some((goal) => goal.id === 'summary' && goal.status === 'started'));
  if (open.length !== 1) return null;
  if (open[0]!.orgId !== identity.orgId && await deps.identity(open[0]!.orgId) === null) return null;
  const now = deps.now ?? Date.now;
  const run = await startRun({ ...deps, setup: async () => { throw new Error('no setup here'); }, keepOrigin: '' } as ConversationSetupDeps, open[0]!, 5, now() + 10_000);
  try {
    const goals = withGoal(run.state.goals, 'summary', 'succeeded');
    run.update((s) => ({ ...s, goals }));
    await run.send('turn', { v: 1, turn: { kind: 'goal', goal: goals.find((g) => g.id === 'summary')!, goals } });
    if (!(await run.end('succeeded', endSummary({ ...ended, setup: 'complete', ...(run.state.filesChanged === undefined ? {} : { files_changed: run.state.filesChanged }) })))) throw new CapyError(STEP_FAILURE_COPY.conversationNotEnded, ERROR_CODES.CONVERSATION_END_NOT_SENT);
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
  readonly discover?: () => Promise<Discovered>;
}): Promise<ConversationSetupDeps> {
  const { readFileSync, statSync } = await import('fs');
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
  /** The session as it is, with the organizations this machine holds keys for. Null when nobody is signed in. */
  const account = async (): Promise<(SignedInOrganizations & { readonly current: string }) | null> => {
    auth = null;
    const result = await signedIn().authenticateSilent();
    const userId = result.success ? result.user_id : undefined;
    if (!userId || !result.organization_id) return null;
    const all = (result.organizations ?? []).map(({ id, name }) => ({ id, name }));
    return { userId, current: result.organization_id, all, paired: all.filter(({ id }) => readLocalRoot(id, userId) !== null) };
  };
  return {
    engine: {
      api: conversationApi(async (method, path, body, headers, timeoutMs) => {
        const reply = await client.conversationRequest(method, path, body, headers, timeoutMs);
        if (reply.status === 401 && renewalOutage(signedIn().getLastRefreshFailure()))
          throw new CapyError('Capy could not renew your sign-in right now. Try again in a moment.', ERROR_CODES.NETWORK_ERROR); // COPY-FLAG
        return reply;
      }),
      store: fileRecoveryStore(localRoot),
      localRoot,
    },
    organizations: account,
    identity: async (wanted) => {
      if (known !== undefined && (wanted === undefined || known.orgId === wanted)) return known;
      const session = await account();
      if (session === null) { why = 'not_signed_in'; return null; }
      const { userId, current, paired } = session;
      // A renewed session can land on an organization this machine has no keys for: use one it is paired into.
      const orgId = wanted ?? (paired.some(({ id }) => id === current) ? current : paired[0]?.id ?? current);
      if (orgId !== current && !(await signedIn().authenticateSilent(orgId)).success) { why = 'not_signed_in'; return null; }
      if (readLocalRoot(orgId, userId) === null) { why = 'no_local_key'; return null; }
      // Recorded beside the keys when they were installed; an older key file may still name it itself.
      const raw = (() => { try { return readFileSync(getOrgKeyPath(orgId, userId), 'utf8'); } catch { return null; } })();
      const transportId = readSourceTransport(orgId, userId) ?? (raw === null ? undefined : parseFilesystemCustodyFile(raw, orgId)?.transportId);
      if (transportId === undefined) { why = 'no_transport_record'; return null; }
      return (known = { userId, orgId, transportId });
    },
    unavailableReason: () => why,
    setup: input.setup,
    ...(input.discover === undefined ? {} : { discover: input.discover }),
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
