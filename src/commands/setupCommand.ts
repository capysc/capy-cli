/**
 * `capy setup` (CAP-891): the one command an agent runs to set a folder up with Capy.
 *
 * It runs the steps that exist already, in order, and stops at the first one that needs the human:
 *   1. Pair: `capy pair` in agent mode (the link, the wait, the one-time code Keep shows).
 *   2. Folder: bare `capy` in agent mode (organization, project, first branch).
 *   3. Agent instructions: the Capy block in AGENTS.md / CLAUDE.md.
 *   4. Discovery: the services and deployment targets the folder shows signs of, from names and files only, and the
 *      next command for each (`core/discovery/scan.ts`, spec 3k section 7).
 *
 * Every stop is the step's own coded refusal, with its elicitation unchanged except for the command to run next, which
 * names `capy setup` so the agent keeps running one command. Running it again is always safe: a step that is done is
 * skipped. It always answers in JSON and never prompts.
 *
 * The steps are injected (`SetupDeps`), so the order and the rewriting are tested without a network.
 */
import type { StepFailure } from '../core/stepFailure';
import { readPendingPairGrant } from '../auth/pairing/pendingGrant';
import { isLocalOnly } from '../config/profileConfig';
import { CATALOG, discover, type Catalog, type Discovery } from '../core/discovery/scan';
import { walkFolder } from '../core/discovery/walk';
import { DISCOVERY_COPY, discoverStep, type Findings } from '../core/discovery/findings';
import { foundServicesByVariable } from '../core/discovery/foundServices';
import type { DiscoveredService } from './connectors/shared';
import { setupSummary, summaryMarkdown, type SetupSummary } from '../core/summary';
import { VARIABLE_NAME, type Discovered } from '../conversation/protocol';
import { githubRepoOf } from '../git/setupPullRequest';
import { basename, join } from 'path';
import { existsSync, readFileSync } from 'fs';
import { FileManager } from '../files/fileManager';
import { CapyError, ERROR_CODES, type CliOptions, type SetupOptions } from '../types/index';
import type { AgentOutcome } from './agentSetup';
import { resolveRepoRoot, writeAgentsBlock, type AgentsFileResult } from './agentsCommand';
import { binName } from './binName';
import { STEP_FAILURE_COPY, stepFailure } from '../core/stepFailure';
import { shellWord } from './setupForm';
import { withFormAsk } from './setupGuidance';
import type { PairAgentOutcome } from './pairAgentCommand';
import { refusalFor } from './projectLifecycleCommand';
import { refuse, settle, type Refusal } from './refusal';

export interface SetupCommandOptions {
  /** `--code`: the one-time code Keep showed the person who approved the pairing. */
  readonly code?: string;
  /** `--title` / `--description`: the agent's intent, which Keep shows on the unlock request a new pairing makes (CAP-925). */
  readonly intent?: SetupIntent;
  /** The answers to the folder questions, as typed (`--folder`, `--org`, `--project`, `--name`, `--branch`, `--protected`, `--share-setup`). */
  readonly answers: FolderAnswers;
  readonly envPath?: string;
  readonly dryRun?: boolean;
  readonly devMode?: boolean;
  readonly apiUrl?: string;
  /** CAP-921: one bounded wait on the open conversation (`--wait`), or `--cancel`, `--note -` and `--wait-seconds` with it. */
  readonly conversationWait?: { readonly flow?: string; readonly waitSeconds?: number; readonly note?: string; readonly cancel?: boolean };
}

/** The agent's own words for what it is doing, as typed. Keep shows them to the human who approves the pairing. */
export interface SetupIntent {
  readonly title?: string;
  readonly description?: string;
}

/** Placeholders for a rerun that still needs the agent's intent. The agent writes both; they are never the human's answers. */
const INTENT_PLACEHOLDERS = '--title <title> --description <description>';

/** The folder answers that were typed, as flags, so a command handed back repeats them. */
function typedFlags(answers: FolderAnswers): readonly string[] {
  const typed: ReadonlyArray<readonly [string, string | undefined]> = [
    ['--folder', answers.folder],
    ['--org', answers.org],
    ['--project', answers.project],
    ['--name', answers.name],
    ['--branch', answers.branch],
    ['--protected', answers.protectedAnswer],
    ['--share-setup', answers.shareAnswer],
    ['--encrypt-env', answers.encryptAnswer],
    ['--choice', answers.choice],
    ['--discover', answers.discoverAnswer],
    ['--deployments', answers.deploymentsAnswer],
    ['--run-scripts', answers.runScriptsAnswer],
    ['--pr', answers.prAnswer],
  ];
  return typed.flatMap(([flag, value]) => (value === undefined ? [] : [flag, shellWord(value)]));
}

/** `command` (a `capy setup` run) with the intent's flags, unless it has them already. */
function withIntent(command: string, bin: string, intent: SetupIntent | undefined): string {
  const prefix = `${bin} setup`;
  if (intent === undefined || / --title | --description /.test(command) || !(command === prefix || command.startsWith(`${prefix} `))) return command;
  const words = [
    ...(intent.title === undefined ? [] : ['--title', shellWord(intent.title)]),
    ...(intent.description === undefined ? [] : ['--description', shellWord(intent.description)]),
  ];
  return `${prefix} ${words.join(' ')}${command.slice(prefix.length)}`;
}

/**
 * A pairing refusal as `capy setup` hands it back. When every link ran out (PAIR_EXPIRED), the saved pairing and its
 * intent are gone, so the human's yes to starting again carries the intent the pairing was started with.
 */
function pairRefusal(r: Refusal, bin: string, folder: string | undefined, intent: SetupIntent | undefined): Refusal {
  const back = forSetup(r, bin, folder);
  const elicitation = back.extra?.elicitation;
  if (back.code !== ERROR_CODES.PAIR_EXPIRED || !isRecord(elicitation) || !isRecord(elicitation.answer) || typeof elicitation.answer.yes !== 'string') return back;
  const answer = { ...elicitation.answer, yes: withIntent(elicitation.answer.yes, bin, intent) };
  return { ...back, extra: { ...back.extra, elicitation: { ...elicitation, answer } } };
}

/** The trimmed intent, or undefined when neither part says anything. */
function intentOf(intent: SetupIntent | undefined): SetupIntent | undefined {
  const title = intent?.title?.trim();
  const description = intent?.description?.trim();
  if (!title && !description) return undefined;
  return { ...(title ? { title } : {}), ...(description ? { description } : {}) };
}

/**
 * A new pairing needs the agent's intent: Keep's unlock request shows it to the human, who approves only what they can
 * see described (Vincent, 2026-11-27). Asked of the agent, never of the human, so this is a plain refusal, not an
 * elicitation. A pairing already waiting keeps the intent it was started with.
 */
function intentRequired(bin: string, answers: FolderAnswers): Refusal {
  const rerun = [`${bin} setup`, ...typedFlags(answers), INTENT_PLACEHOLDERS, '--json'].join(' ');
  return {
    code: ERROR_CODES.SETUP_INTENT_REQUIRED,
    message: `Setup is about to ask the human to approve an unlock request in Keep. Describe it in your own words: what you are setting up and why (--title, at most 120 characters), and what you will do once it is approved (--description, at most 600 characters). Then run \`${rerun}\`.`, // COPY-FLAG
    exitCode: 1,
    extra: { next_command: rerun, fields: ['title', 'description'] },
  };
}

/** The folder as it stands when it is a Capy project already. */
export interface LinkedFolder {
  readonly organizationId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly activeBranch: string | null;
  /** The first branch of a setup of this folder that stopped half way, when its marker is still there. */
  readonly pendingSetup?: { readonly branch: string; readonly protected: boolean };
}

export type FolderAnswers = Pick<SetupOptions, 'org' | 'project' | 'name' | 'branch' | 'protectedAnswer' | 'shareAnswer' | 'encryptAnswer' | 'folder' | 'choice' | 'discoverAnswer' | 'deploymentsAnswer' | 'prAnswer' | 'runScriptsAnswer' | 'manageAnswer'>;

export type FolderOutcome = AgentOutcome | { readonly kind: 'sync'; readonly ignoredFlags?: readonly string[] } | undefined;

/** `waiting`: a pairing started on this machine can still be approved. `expired`: its link has run out. */
export type PendingPair = 'none' | 'waiting' | 'expired';

export interface SetupDeps {
  /** Whether the active profile is local-only: no organization and no server, so there is nothing to set up against. */
  readonly localOnly: () => boolean;
  readonly pendingPair: () => PendingPair;
  /** The intent the pending pairing was started with, if any (read before a wait, which may delete it). */
  readonly pendingIntent?: () => SetupIntent | undefined;
  /** Agent-mode `capy pair`: `wait` polls the pending pairing (with the code, when there is one); otherwise a new one starts. */
  readonly pair: (step: { readonly missingKeys?: boolean; readonly wait: boolean; readonly code?: string; readonly noRenew?: boolean; readonly intent?: SetupIntent }) => Promise<PairAgentOutcome>;
  /** Agent-mode bare `capy`, with the answers that were typed, or with `answers` in their place. */
  readonly folder: (answers?: FolderAnswers) => Promise<FolderOutcome>;
  readonly linked: () => Promise<LinkedFolder>;
  /** The refusal when nobody is signed in (for `orgId`, when the folder names one); undefined when someone is. Never a browser. */
  readonly session: (orgId: string | undefined) => Promise<Refusal | undefined>;
  /** Writes the Capy block (or, with `apply` false, reports what it would write). */
  readonly agentsFiles: (apply: boolean) => readonly AgentsFileResult[];
  /** Discovery over the folder (names and files only; never fails setup). */
  readonly discovery: () => Discovery;
  /** The folder's variable names for the summary (CAP-952); never a value. Missing or failing means none. */
  readonly envNames?: () => readonly string[];
  /**
   * CAP-981: records each variable's found service in keep.lock through connect's writer (`source: "discovery"`).
   * The input is the validated findings, never the summary. A code when it could not be recorded; undefined otherwise.
   */
  readonly recordServices?: (found: ReadonlyMap<string, DiscoveredService>) => Promise<string | undefined>;
  /**
   * CAP-979: discovery's stage of deploy.json. Adds a minimal target (`{name, kind, repo?, branch}`) for each detected
   * deployment that has no target yet, then sends the folder's deploy.json to Capy. A failure comes back, never a throw.
   */
  readonly recordDeployTargets?: (kinds: readonly string[], branch: string) => Promise<StepFailure | undefined>;
}

export type SetupOutcome =
  | { readonly kind: 'refusal'; readonly refusal: Refusal }
  | { readonly kind: 'done'; readonly result: Readonly<Record<string, unknown>> };

type Outcome = SetupOutcome;
const refusal = (r: Refusal): Outcome => ({ kind: 'refusal', refusal: r });

/**
 * A step's "run this next" as the `capy setup` run that does the same: the pairing wait, the pairing code, a new
 * pairing, and the folder answers. Anything else is left as it is.
 */
export function asSetupCommand(command: string, bin: string, folder?: string): string {
  return withFolder(asSetupCommandIn(command, bin), bin, folder);
}

/**
 * A `--folder` the human answered is repeated on every command handed back, so a run that pairs first (whose wait and
 * code commands name no folder of their own) carries on in the folder they chose instead of asking again.
 */
export function withFolder(command: string, bin: string, folder: string | undefined): string {
  if (folder === undefined || / --folder /.test(command)) return command;
  for (const prefix of [`${bin} setup`, `${bin} summary`, bin]) {
    if (command === prefix || command.startsWith(`${prefix} -`)) return `${prefix} --folder ${shellWord(folder)}${command.slice(prefix.length)}`;
  }
  return command;
}

function asSetupCommandIn(command: string, bin: string): string {
  const wait = command.replace(/ --json$/, '');
  // CAP-1035/CAP-1039: a sign-in grant is answered with `capy --remote`, a key handover with `capy pair`; setup answers both.
  for (const verb of ['pair', '--remote']) {
    if (wait.startsWith(`${bin} ${verb} --wait --code `)) return `${bin} setup --code ${wait.slice(`${bin} ${verb} --wait --code `.length)} --json`;
    if (wait === `${bin} ${verb} --wait`) return `${bin} setup --json`;
    // CAP-913: starting again after the last link expired is setup again, which starts a new pairing when signed out.
    if (command === `${bin} ${verb} --json`) return `${bin} setup --json`;
  }
  if (command.startsWith(`${bin} -`)) return `${bin} setup ${command.slice(bin.length + 1)}`;
  return command;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The refusal with the commands of its elicitation's `answer` rewritten to `capy setup`. */
export function forSetup(r: Refusal, bin: string, folder?: string): Refusal {
  const next = r.extra?.next_command;
  const withNext = folder === undefined || typeof next !== 'string' ? r : { ...r, extra: { ...r.extra, next_command: asSetupCommand(next, bin, folder) } };
  const elicitation = withNext.extra?.elicitation;
  if (!isRecord(elicitation) || !isRecord(elicitation.answer)) return withNext;
  const answer = Object.fromEntries(
    Object.entries(elicitation.answer).map(([key, value]) => [key, typeof value === 'string' ? asSetupCommand(value, bin, folder) : value]),
  );
  return { ...withNext, extra: { ...withNext.extra, elicitation: { ...elicitation, answer } } };
}

/** Whether the folder step stopped only because nobody is signed in and pairing is the way in. */
function needsPairing(r: Refusal): boolean {
  return r.code === ERROR_CODES.ORG_KEYS_MISSING || (r.code === ERROR_CODES.AUTH_FAILED && typeof r.extra?.next_command === 'string');
}

/** Not signed in, and this run starts no pairing: the same refusal, pointing at `capy setup` instead of `capy pair`. */
function notPaired(r: Refusal, bin: string, dryRun: boolean, folder: string | undefined): Refusal {
  // A run that pairs needs the agent's intent for the unlock request, so a dry run hands back the command with its placeholders.
  const again = withFolder(dryRun ? `${bin} setup ${INTENT_PLACEHOLDERS} --json` : `${bin} setup --json`, bin, folder);
  return {
    ...r,
    message: r.code === ERROR_CODES.ORG_KEYS_MISSING ? `This device needs organization keys. Run \`${again}\` to pair.`
      : dryRun
      ? `Not signed in. A dry run starts no pairing: run \`${again}\` to pair.` // COPY-FLAG
      : `Still not signed in after pairing. Run \`${again}\` again.`, // COPY-FLAG
    extra: { ...r.extra, next_command: again },
  };
}

function linkedResult(folder: LinkedFolder, ignoredFlags: readonly string[], bin: string, dryRun: boolean, typedFolder?: string): Readonly<Record<string, unknown>> {
  return {
    created: false,
    already_set_up: true,
    org: { id: folder.organizationId ?? null },
    project: { id: folder.projectId ?? null, name: folder.projectName ?? null },
    branch: { name: folder.activeBranch, protected: null },
    ...(ignoredFlags.length === 0 ? {} : { ignored_flags: ignoredFlags }),
    // Setup links and reports; it does not sync. Bare `capy` brings the folder's variables up to date.
    ...(dryRun ? {} : { next: withFolder(`${bin} --json`, bin, typedFolder) }),
  };
}

/** Steps 3 and 4, once the folder is a project: the agent instructions and discovery. */
async function finish(options: SetupCommandOptions, deps: SetupDeps, folder: Readonly<Record<string, unknown>>): Promise<Outcome> {
  const dryRun = options.dryRun === true;
  const { ok: _ok, dry_run: _dryRun, ...rest } = folder;
  // CAP-936: skipped (or "Not now"): nothing was created, so nothing is written here either and nothing is discovered.
  if (folder.skipped === true) return { kind: 'done', result: { ok: true, setup: 'skipped', ...rest } };
  const files = await settle(async () => deps.agentsFiles(!dryRun));
  if (!files.ok) return refusal(refusalFor(files.error));
  const scan = scanOrDefault<Discovery>(() => deps.discovery(), NOTHING_FOUND);
  const discovery = inScope(scan.value, options.answers);
  const env = scanOrDefault<readonly string[]>(() => deps.envNames?.() ?? [], []);
  const names = env.value;
  const unread = scan.error ?? env.error;
  // CAP-980: a scan that could not read part of the folder is said, with the command that scans again.
  const bin0 = binName(options.devMode === true);
  const scanIncomplete = unread !== undefined ? { scan_incomplete: stepFailure(unread, STEP_FAILURE_COPY.scanIncomplete, bin0, DISCOVERY_COPY.command(bin0)) } : {};
  const head = { ok: true, setup: dryRun ? 'dry_run' : 'complete', ...rest, agents_files: files.value, ...scanIncomplete };
  // CAP-971: discovery is the agent's. When the Set up step looks for services or deployments, the scan is only its
  // suggestions and the summary comes from the agent's findings (`capy summary --findings`), not from here.
  // A dry run changes nothing, so it hands back no discovery to do.
  const scope = { services: options.answers.discoverAnswer !== 'no', deployments: options.answers.deploymentsAnswer !== 'no' };
  if (dryRun) return { kind: 'done', result: head };
  if (scope.services || scope.deployments) {
    const bin = binName(options.devMode === true);
    return { kind: 'done', result: { ...head, discover: discoverStep(discovery, names, withFolder(DISCOVERY_COPY.command(bin), bin, options.answers.folder), scope) } };
  }
  const summary = setupSummary({ project: nameOf(rest.project), org: nameOf(rest.org), branch: nameOf(rest.branch), names, discovery, groupServices: false });
  return { kind: 'done', result: { ...head, summary, summary_display: summaryMarkdown(summary) } };
}

/**
 * CAP-981: the found services recorded on their variables through connect's writer. From the validated findings and
 * the project's names, never from the summary. Never fails setup: a failure comes back as its code.
 */
export async function recordServicesOrNone(deps: Pick<SetupDeps, 'recordServices'>, findings: Pick<Findings, 'services'>, names: readonly string[]): Promise<string | undefined> {
  try {
    return await deps.recordServices?.(foundServicesByVariable(findings, names));
  } catch (err) {
    return err instanceof CapyError ? err.code : ERROR_CODES.SERVICE_ERROR;
  }
}


/** `{name}` of a result's org, project or branch, when it has one. */
function nameOf(value: unknown): string | null {
  return isRecord(value) && typeof value.name === 'string' && value.name !== '' ? value.name : null;
}

/**
 * CAP-936: the Set up step's scope. "Discover application services" off leaves the services (and the names that match
 * none) out; "Manage where your secrets go" off leaves the deployment targets out. Encrypting is never optional.
 */
export function inScope(discovery: Discovery, answers: Pick<FolderAnswers, 'discoverAnswer' | 'deploymentsAnswer'>): Discovery {
  return {
    ...discovery,
    ...(answers.discoverAnswer === 'no' ? { services: [], unmapped: [] } : {}),
    ...(answers.deploymentsAnswer === 'no' ? { infrastructure: [] } : {}),
  };
}

/** Where a run is: whether it may still pair, and whether it has already picked a half-finished setup back up. */
interface Progress {
  readonly mayPair: boolean;
  readonly resumed: boolean;
}

/** Nobody is signed in: pairing comes first, then the folder again. A dry run changes nothing, so it starts no pairing. */
async function pairThenFolder(options: SetupCommandOptions, deps: SetupDeps, signedOut: Refusal, progress: Progress): Promise<Outcome> {
  const bin = binName(options.devMode === true);
  const folder = options.answers.folder;
  if (!needsPairing(signedOut)) return refusal(forSetup(signedOut, bin, folder));
  if (!progress.mayPair || options.dryRun === true) return refusal(notPaired(signedOut, bin, options.dryRun === true, folder));
  // A pairing that is waiting is waited on, and one whose link ran out is renewed by that wait; a second one never starts beside it.
  const wait = deps.pendingPair() !== 'none';
  const intent = intentOf(options.intent);
  if (!wait && intent === undefined) return refusal(intentRequired(bin, options.answers));
  const started = wait ? intentOf(deps.pendingIntent?.()) : intent;
  const paired = await deps.pair(wait ? { wait } : { wait, intent, ...(signedOut.code === ERROR_CODES.ORG_KEYS_MISSING ? { missingKeys: true } : {}) });
  return paired.kind === 'refusal' ? refusal(pairRefusal(paired.refusal, bin, folder, started)) : folderStep(options, deps, { ...progress, mayPair: false });
}

/**
 * The folder is linked to a project already. That alone is not "set up": this machine may never have been paired, and
 * an earlier setup may have stopped after the project was created. Both are settled before anything is written.
 */
async function linkedStep(options: SetupCommandOptions, deps: SetupDeps, progress: Progress, ignoredFlags: readonly string[]): Promise<Outcome> {
  const state = await deps.linked();
  const signedOut = await deps.session(state.organizationId);
  if (signedOut !== undefined) return pairThenFolder(options, deps, signedOut, progress);
  const pending = state.pendingSetup;
  if (pending !== undefined && state.projectName !== undefined && !progress.resumed) {
    // The answers are the ones the human gave to the run that stopped; the folder kept them.
    const again = await deps.folder({ ...options.answers, name: state.projectName, branch: pending.branch, protectedAnswer: pending.protected ? 'yes' : 'no' });
    return afterFolder(options, deps, again, { ...progress, resumed: true });
  }
  return finish(options, deps, linkedResult(state, ignoredFlags, binName(options.devMode === true), options.dryRun === true, options.answers.folder));
}

async function afterFolder(options: SetupCommandOptions, deps: SetupDeps, folder: FolderOutcome, progress: Progress): Promise<Outcome> {
  if (folder === undefined) {
    return refusal({ code: ERROR_CODES.SERVICE_ERROR, message: 'This folder cannot be set up here. Run setup in the folder you want to set up, or pass --folder.', exitCode: 1 }); // COPY-FLAG
  }
  if (folder.kind === 'sync') return linkedStep(options, deps, progress, folder.ignoredFlags ?? []);
  if (folder.kind === 'done') return finish(options, deps, folder.result);
  return pairThenFolder(options, deps, folder.refusal, progress);
}

async function folderStep(options: SetupCommandOptions, deps: SetupDeps, progress: Progress): Promise<Outcome> {
  return afterFolder(options, deps, await deps.folder(), progress);
}

/** What `capy setup` ends with: the stop of the first step that needs the human, or the finished setup. */
export async function setupOutcome(options: SetupCommandOptions, deps: SetupDeps): Promise<Outcome> {
  const bin = binName(options.devMode === true);
  // Before any step: a linked folder would otherwise reach the pairing start, which local-only mode never allows.
  if (deps.localOnly()) {
    return refusal({ code: ERROR_CODES.SERVICE_ERROR, message: `\`${bin} setup\` is disabled in local-only mode: there is no organization or server to set up against.`, exitCode: 1 }); // COPY-FLAG
  }
  const code = options.code?.trim() || undefined;
  // A code means the person has just approved a pairing: finish that one first, even when its link ran out on this
  // machine's clock, since the service may still hold the approval (CAP-902); the service decides. With no pairing
  // pending the code has been used already (a rerun), and the folder step says whether pairing is still needed.
  const pending = deps.pendingPair();
  if (code !== undefined && options.dryRun !== true && pending !== 'none') {
    // A pairing that ran out locally is not renewed here: someone may be signed in already. If the service says it is
    // gone, it is dropped and the folder step decides, starting a new pairing only when nobody is signed in.
    const started = intentOf(deps.pendingIntent?.());
    const paired = await deps.pair({ wait: true, code, ...(pending === 'expired' ? { noRenew: true } : {}) });
    const gone = pending === 'expired' && paired.kind === 'refusal' && paired.refusal.code === ERROR_CODES.PAIR_EXPIRED;
    if (paired.kind === 'refusal' && !gone) return refusal(pairRefusal(paired.refusal, bin, options.answers.folder, started));
  }
  return folderStep(options, deps, { mayPair: true, resumed: false });
}

export function realDeps(options: SetupCommandOptions): SetupDeps {
  const devMode = options.devMode === true;
  const setup: SetupOptions = { ...options.answers, json: true, nonTty: true, agentMode: true };
  const cliOptions: CliOptions = { envPath: options.envPath, dryRun: options.dryRun, protocol: true, setup };
  return {
    localOnly: () => isLocalOnly(),
    pendingPair: () => {
      const grant = readPendingPairGrant();
      if (grant === null) return 'none';
      return Date.now() < Date.parse(grant.expiresAt) ? 'waiting' : 'expired';
    },
    pendingIntent: () => {
      const renew = readPendingPairGrant()?.renew;
      return renew === undefined ? undefined : { title: renew.intentTitle, description: renew.intentDescription };
    },
    pair: async (step) => {
      const { pairAgentOutcome } = await import('./pairAgentCommand');
      // CAP-935: `capy setup` starts setup pairings; the folder (keep.lock or not) decides whether this one is.
      const { organizationHint } = await import('../auth/pairing/pairScope');
      return pairAgentOutcome({ missingKeys: step.missingKeys, org: organizationHint(options.answers.org), json: true, wait: step.wait, code: step.code, noRenew: step.noRenew, ...(step.intent ?? {}), setup: true, devMode, ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }) });
    },
    folder: async (answers) => {
      const { CapyCommand } = await import('./capyCommand');
      const withAnswers: CliOptions = answers === undefined ? cliOptions : { ...cliOptions, setup: { ...answers, json: true, nonTty: true, agentMode: true } };
      return new CapyCommand(withAnswers, devMode).folderSetupOutcome();
    },
    linked: async () => {
      const { CapyCommand } = await import('./capyCommand');
      return new CapyCommand(cliOptions, devMode).linkedFolder();
    },
    session: async (orgId) => {
      const { CapyCommand } = await import('./capyCommand');
      return new CapyCommand(cliOptions, devMode).signedOutRefusal(orgId);
    },
    agentsFiles: (apply) => writeAgentsBlock(resolveRepoRoot(process.cwd()), apply),
    envNames: () => Object.keys(new FileManager().readEnvFile(options.envPath)),
    recordServices: async (found) => {
      const { CapyCommand } = await import('./capyCommand');
      return new CapyCommand(cliOptions, devMode).recordDiscoveredServices(found);
    },
    recordDeployTargets: async (kinds, branch) => {
      const { recordMinimalTargets } = await import('../deploy/recordMinimalTargets');
      recordMinimalTargets(process.cwd(), kinds, branch);
      const { CapyCommand } = await import('./capyCommand');
      return new CapyCommand(cliOptions, devMode).sendDeployConfig();
    },
    discovery: () => {
      // CAP-980: an unreadable .env is reported by `finish` (through `envNames`), and the folder is still scanned. An
      // unreadable folder throws, so `scanOrDefault` reports it instead of an empty scan passing as none.
      const envNames = scanOrDefault(() => Object.keys(new FileManager().readEnvFile(options.envPath)), []).value;
      const walk = walkFolder(process.cwd());
      return discover({
        files: walk.files,
        truncated: walk.truncated,
        envNames,
        envIsSet: (name) => (process.env[name] ?? '') !== '',
        bin: binName(devMode),
      });
    },
  };
}

/** The folder's .gitignore as it is on disk, or null when it has none. */
function gitignoreText(folder: string): string | null {
  const file = join(folder, '.gitignore');
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/** What a file in the summary's Files Changed had done to it. Keep branches on it, never on the path. */
export type FileChange = 'encrypted' | 'scripts_wrapped' | 'ignore_rules_added' | 'written';

/**
 * The files a finished setup changed, for the summary's Files Changed, from the run's own facts: the .env when
 * it was rewritten encrypted (an .env left as it was is never listed), package.json when scripts were wrapped, the
 * .gitignore when this run changed it, and keep.lock when it was written.
 */
export function filesChanged(result: Readonly<Record<string, unknown>>, gitignoreChanged: boolean): ReadonlyArray<{ readonly path: string; readonly change: FileChange; readonly scripts?: readonly string[] }> {
  const scripts = result.scripts as { readonly file?: unknown; readonly wrapped?: unknown } | undefined;
  const wrapped = Array.isArray(scripts?.wrapped) ? scripts.wrapped.filter((n): n is string => typeof n === 'string') : [];
  return [
    ...(result.env_encrypted === true ? [{ path: '.env', change: 'encrypted' as const }] : []),
    ...(gitignoreChanged ? [{ path: '.gitignore', change: 'ignore_rules_added' as const }] : []),
    ...(wrapped.length > 0 ? [{ path: typeof scripts?.file === 'string' ? scripts.file : 'package.json', change: 'scripts_wrapped' as const, scripts: wrapped }] : []),
    ...(result.keep_lock_written === true ? [{ path: 'keep.lock', change: 'written' as const }] : []),
    ...agentsFilesWritten(result.agents_files),
  ];
}

/** The agent instructions files (AGENTS.md, CLAUDE.md) this run created or changed, by the action their writer reported. */
const AGENTS_FILE_WRITTEN: ReadonlySet<unknown> = new Set<AgentsFileResult['action']>(['created', 'updated']);
function agentsFilesWritten(files: unknown): ReadonlyArray<{ readonly path: string; readonly change: FileChange }> {
  if (!Array.isArray(files)) return [];
  return files.flatMap((f) => (isRecord(f) && typeof f.path === 'string' && AGENTS_FILE_WRITTEN.has(f.action) ? [{ path: f.path, change: 'written' as const }] : []));
}

/** A finished setup carries the files it changed, for its summary (now, or once the agent's findings are in). */
function withFilesChanged(outcome: Outcome, gitignoreChanged: boolean): Outcome {
  if (outcome.kind !== 'done' || (outcome.result.summary === undefined && outcome.result.discover === undefined)) return outcome;
  return { kind: 'done', result: { ...outcome.result, files_changed: filesChanged(outcome.result, gitignoreChanged) } };
}

/**
 * The Discover step's card for the current folder: the catalog's services with the .env names each claims,
 * and the deploy targets found, before anything is saved. Names and ids only. An unreadable scan shows nothing found.
 */
export function discoveryCard(deps: Pick<SetupDeps, 'discovery' | 'envNames'>, folder: string = process.cwd(), catalog: Catalog = CATALOG): Discovered {
  const discovery = scanOrDefault<Discovery>(() => deps.discovery(), NOTHING_FOUND).value;
  const names = scanOrDefault<readonly string[]>(() => deps.envNames?.() ?? [], []).value;
  const summary = setupSummary({ project: null, org: null, branch: null, names, discovery }, catalog);
  const repo = githubRepoOf(folder);
  return {
    folder: basename(folder),
    repo: repo === null ? null : `${repo.owner}/${repo.name}`,
    // Keep refuses a card with any other name or id: .env files may hold names like A.b, and catalog ids may hold a _.
    services: summary.services.map((s) => ({ id: s.id.replaceAll('_', '-'), label: s.label, names: s.names.filter((name) => VARIABLE_NAME.test(name)) })),
    deployments: summary.deployments.map((d) => ({ id: d.id, label: d.label })),
  };
}

const NOTHING_FOUND: Discovery = {
  catalog_version: CATALOG.version, services: [], unmapped: [], infrastructure: [],
  scanned: { files: 0, truncated: false, names_capped: false },
};

/** Discovery is optional. Keep the first failure code alongside the fallback result. */
function scanOrDefault<T>(read: () => T, fallback: T) {
  try {
    return { value: read(), error: undefined } as const;
  } catch (err) {
    return { value: fallback, error: err instanceof CapyError ? err.code : ERROR_CODES.SCAN_INCOMPLETE } as const;
  }
}

/** What opening the conversation answers itself; any other refusal is a step that comes before it. */
const OPENING_CODES: ReadonlySet<string> = new Set([ERROR_CODES.CONVERSATION_OPEN, ERROR_CODES.CONVERSATION_UNAVAILABLE]);

/**
 * `capy setup` asks its folder questions only in a Keep conversation. A wait (`--wait`) carries on the open one;
 * otherwise setup runs up to its first question and opens a conversation for it.
 */
async function conversationOrSetup(options: SetupCommandOptions, deps: SetupDeps): Promise<Outcome> {
  const wait = options.conversationWait;
  const { aboutOf, realConversationDeps, restartCommand, setupQuestion, waitSetupConversation, openSetupConversation } = await import('./setupConversation');
  const conversation = await realConversationDeps({
    devMode: options.devMode === true,
    ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
    setup: async (answers) => {
      const withAnswers: SetupCommandOptions = { ...options, answers, conversationWait: undefined };
      const before = gitignoreText(process.cwd());
      return withFilesChanged(await setupOutcome(withAnswers, realDeps(withAnswers)), before !== gitignoreText(process.cwd()));
    },
    discover: async () => discoveryCard(realDeps(options)),
  });
  // The wait's `--folder` only finds the conversation (the run has entered it): it never answers the folder question.
  if (wait !== undefined) return waitSetupConversation({ ...wait, answers: { ...options.answers, folder: undefined } }, conversation);
  const outcome = await setupOutcome(options, deps);
  if (outcome.kind !== 'refusal') return outcome;
  const bin = binName(options.devMode === true);
  if (options.dryRun === true) {
    if (setupQuestion(outcome.refusal) === null) return outcome;
    const folder = options.answers.folder;
    const next = restartCommand(bin, aboutOf(options.intent), folder === undefined ? {} : { folder });
    return { kind: 'done', result: { ok: true, setup: 'dry_run', created: false, message: `Setup asks its questions in Keep, and a dry run opens nothing there. Nothing was changed. Run \`${next}\` to set up.`, next_command: next } }; // COPY-FLAG
  }
  const opened = await pairedIfSignedOut(options, deps, await openSetupConversation(outcome.refusal, conversation, options.answers, options.intent));
  // A stop before the folder questions (pairing first, on a fresh machine, or the org) hands back `capy setup` commands
  // with the agent's title and description, so the conversation the next run opens is described too.
  return opened.kind === 'refusal' && !OPENING_CODES.has(opened.refusal.code)
    ? { kind: 'refusal', refusal: withFormAsk(withIntentFlags(forSetup(opened.refusal, bin), bin, options.intent)) } : opened;
}

/**
 * CAP-957 (spec 3m "An unpaired machine"): when Keep can't ask because nobody is signed in, setup pairs first, with the
 * same unlock link and intent; once paired, the next run opens the conversation. Any other outcome is kept as it is.
 */
async function pairedIfSignedOut(options: SetupCommandOptions, deps: SetupDeps, opened: Outcome): Promise<Outcome> {
  if (opened.kind !== 'refusal' || opened.refusal.code !== ERROR_CODES.CONVERSATION_UNAVAILABLE
    || (opened.refusal.extra?.conversation_unavailable as { reason?: string } | undefined)?.reason !== 'not_signed_in') return opened;
  const signedOut = await deps.session(undefined);
  return signedOut !== undefined && needsPairing(signedOut) ? pairThenFolder(options, deps, signedOut, { mayPair: true, resumed: false }) : opened;
}

/** Every `capy setup` command a refusal hands back, with the agent's title and description kept. */
export function withIntentFlags(r: Refusal, bin: string, intent?: { readonly title?: string; readonly description?: string }): Refusal {
  const prefix = `${bin} setup`;
  const described = (command: string): string => `${command}${intent?.title !== undefined && !/ --title /.test(command) ? ` --title ${shellWord(intent.title)}` : ''}${
    intent?.description !== undefined && !/ --description /.test(command) ? ` --description ${shellWord(intent.description)}` : ''}`;
  const add = (command: unknown): unknown => (typeof command === 'string' && (command === prefix || command.startsWith(`${prefix} `)) ? described(command) : command);
  const extra = r.extra;
  if (!extra) return r;
  const elicitation = extra.elicitation;
  return {
    ...r,
    extra: {
      ...extra,
      ...(typeof extra.next_command === 'string' ? { next_command: add(extra.next_command) } : {}),
      ...(isRecord(elicitation) && isRecord(elicitation.answer)
        ? { elicitation: { ...elicitation, answer: Object.fromEntries(Object.entries(elicitation.answer).map(([key, value]) => [key, add(value)])) } } : {}),
    },
  };
}

/** `capy setup`. The outcome is computed first and printed after; stdout is only ever the one JSON object. */
export async function setupCommand(options: SetupCommandOptions, deps: SetupDeps = realDeps(options)): Promise<void> {
  const settled = await settle(() => conversationOrSetup(options, deps));
  const outcome: Outcome = settled.ok ? settled.value : refusal(refusalFor(settled.error));
  if (outcome.kind === 'refusal') return refuse(true, outcome.refusal);
  // One line, as the refusal prints it (CAP-959): a long result must not be cut in an agent's shell tool.
  console.log(JSON.stringify(outcome.result));
}
