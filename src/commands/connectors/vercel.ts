/**
 * `capy connect vercel` — a ONE-TIME IMPORT of a Vercel project's environment
 * variables into this project's `.env`, then encrypted + synced the same way
 * every other connector's write lands (CAP-696). It mirrors
 * `capy connect dokploy` (`./dokploy.ts`): same flags, same outcomes, same
 * safety rules, same discovery sequence.
 *
 * Import is READ-ONLY on the Vercel side — see `deploy/vercelApi.ts`, whose
 * client type has no way to write. The Vercel token is never stored by THIS
 * file: it resolves from the org system store's `_CONNECTOR_VERCEL_TOKEN`
 * (which the store may prompt for and save, once, on an admin's first use),
 * or the variable named by `--token-env` / `$VERCEL_TOKEN`. It is resolved
 * before any Vercel request and never prompted for under `--dry-run`,
 * `--json` or `--web`.
 *
 * Environment → Capy branch: `production`, `preview`, `development`, or a
 * custom environment's slug. One Vercel record that targets several
 * environments counts in each. With `--discover`, every environment is
 * imported onto a branch of the same name, unless `--import-environment
 * <environment>[=<branch>]` (repeatable) is given: then ONLY the named
 * environments are imported, each onto its named branch (a branch that
 * already exists is checked out and imported into as any import is; none is
 * merged). The mapping is checked (`vercelEnvironmentMap.ts`) before any
 * request, and every later step (plan, dry run, import, placeholders,
 * skipped report, keep.lock rows, the discovery commit) uses the branch.
 * What is NOT imported is reported by stable
 * reason, names only: `git_branch_scoped` (a preview record scoped to one git
 * branch — it is not an all-branches preview var), `vercel_system`,
 * `unsupported_type`, `duplicate_key`, `empty_value`.
 *
 * A value Vercel has but will not give back (`sensitive_unreadable`,
 * `legacy_secret_unreadable`, or a value route answer with `decrypted: false`,
 * `value_not_decrypted`, or a 404 on that one
 * record's value route, `value_not_found`) is not skipped: it becomes a PLACEHOLDER on the Capy
 * branch of every environment it is in. A placeholder is a flag on the
 * variable's keep.lock entry, with no value (`core/placeholder.ts`). A name
 * that already has a value in Capy keeps it, untouched, and is reported in
 * `kept` (code `CAPY_VALUE_KEPT`), not in `skipped`.
 *
 * Every refusal for a missing or rejected token carries the Vercel token page
 * (`link`) and what to do (`remedy`), with the team's slug when `--team` names it.
 *
 * "Connect is for retrieval, target is for deploy": this connector imports
 * values and NEVER creates, offers or writes a deploy target.
 * `capy deploy vercel --discover` is what creates targets, and it pushes no values.
 */
import { SHELL_SAFE_PATTERN, confirmFromTerminalMessage, formElicitation, needsHumanChoice, needsHumanYes, rerunAdding } from '../agentConfirm';
import { syncFolder, type FolderSync, type GateOptions } from '../../sync/gate';
import { classifyImportCandidates } from '../../deploy/importConflicts';
import {
  DEFAULT_VERCEL_TOKEN_ENV,
  VERCEL_TARGET_SECRET_NAME,
  VercelApiError,
  VercelClient,
  VercelCustomEnvironment,
  VercelEnvRecord,
  VercelEnvironmentInfo,
  VercelFetchLike,
  VercelImportSource,
  VercelProject,
  VercelSkippedRecord,
  VercelSystemStoreCallOptions,
  VercelTeam,
  VercelTokenSource,
  availableEnvironments,
  isPlaceholderReason,
  buildEnvironmentPlans,
  createVercelClient,
  describeVercelTokenProblem,
  mapVercelApiError,
  parseVarList,
  resolveEnvValues,
  resolveNamedTeam,
  resolveTeam,
  resolveVercelToken,
  vercelSecretsMayPrompt,
} from '../../deploy/vercelApi';
import { formatKeyHelp, keyHelpFields, teamSlugOf, vercelKeyHelp, vercelTokenProblemHelp } from '../../deploy/keyHelp';
import { createInterface } from 'node:readline';
import { ConnectorMetadata, ERROR_CODES } from '../../types/index';
import { isInteractive } from '../../ui/interactive';
import { listOrgProjectsOrUnavailable } from '../capyCommand';
import { defaultDiscoveryCommitBranchName, snapshotPathStatus } from '../../git/discoveryCommit';
import { fingerprint, ResolvedContext } from './shared';
import {
  ConnectFailure,
  ConnectOpts,
  ConnectorModule,
  ConnectResult,
  ImportOutcome,
  ImportKept,
  ImportPlaceholder,
  ImportSkip,
  ImportWarning,
  RotateResult,
} from './registry';
import {
  CandidateRepo,
  DiscoveryCollision,
  DiscoveryContext,
  DiscoveryOutcome,
  DiscoveryPlan,
  DiscoveryPlanFolder,
  applyCollisionResolutions,
  branchNameOf,
  findCandidateReposResult,
  orderEnvironments,
  resolveCollisions,
  runDiscoverySequences,
} from './dokployDiscovery';
import { CONNECTOR_DISCOVERY_CODES } from './discoveryCodes';
import {
  ExistingProjectsSnapshot,
  buildRealDiscoverySequenceDeps,
  commitForAppliedRepos,
  commitPreviewForFolders,
  computeOverwritePlan,
  computeSameRunNameCollisions,
  OverwritePlan,
  defaultAskDiscoveryCommitBranchName,
  defaultAskDiscoveryProjectName,
  defaultAskExistingOrNewProject,
  defaultConfirm,
  defaultPickCollisionWinner,
  discoveryCommitPathsFor,
  tracksDiscoveryFolder,
  peekLocalKeepForFolder,
} from './discoverySteps';
import { buildVercelDiscoveryPlan, reportVercelDiscovery } from './vercelDiscovery';
import { EnvironmentBranchChoice, optionConflict, parseEnvironmentChoices } from './vercelEnvironmentMap';
import { VERCEL_CONNECTOR_SECRET_NAME } from '../../deploy/vercelApi';

const VERCEL_COMMIT_MESSAGE = 'chore(capy): import Vercel environments';

type Failure = ConnectFailure;

// ── Prompts (real `inquirer`; every one is injectable) ──────────────────────

// COPY-FLAG: new user-facing string, minimal/neutral wording.
async function defaultSelectVars(candidates: readonly string[]): Promise<readonly string[]> {
  if (candidates.length === 0) return [];
  const inquirer = (await import('inquirer')).default;
  const { picked } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'picked',
      message: 'Which variables to import from Vercel:',
      choices: candidates.map((name) => ({ name, value: name, checked: true })),
    },
  ]);
  return picked;
}

// COPY-FLAG: new user-facing string, minimal/neutral wording.
async function defaultPickTeam(teams: readonly VercelTeam[]): Promise<string> {
  const inquirer = (await import('inquirer')).default;
  const { picked } = await inquirer.prompt([
    { type: 'list', name: 'picked', message: TEAM_QUESTION, choices: teams.map((t) => ({ name: t.slug, value: t.id })) },
  ]);
  return picked;
}

// COPY-FLAG: new user-facing string, minimal/neutral wording.
async function defaultAskProject(): Promise<string> {
  const inquirer = (await import('inquirer')).default;
  const { project } = await inquirer.prompt([
    {
      type: 'input',
      name: 'project',
      message: PROJECT_QUESTION,
      validate: (v: string) => (v.trim() ? true : 'required'),
      filter: (v: string) => v.trim(),
    },
  ]);
  return project;
}

export interface VercelConnectorDeps {
  /** Discovery mode only: bare `capy` in one discovered folder (sync/gate.ts `syncFolder`). Injectable for tests. */
  syncFolder?: (dir: string, gate: GateOptions) => Promise<FolderSync>;
  fetch?: VercelFetchLike;
  env?: Record<string, string | undefined>;
  cwd?: string;
  now?: () => Date;
  /** Injectable so a 429 test never really waits. */
  sleep?: (ms: number) => Promise<void>;
  confirm?: (message: string, defaultValue: boolean) => Promise<boolean>;
  selectVars?: (candidates: readonly string[]) => Promise<readonly string[]>;
  pickTeam?: (teams: readonly VercelTeam[]) => Promise<string>;
  askProject?: () => Promise<string>;
  pickCollisionWinner?: (collision: DiscoveryCollision) => Promise<string>;
  askExistingOrNewProject?: (existing: ReadonlyArray<{ id: string; name: string }>, defaultName: string) => Promise<string>;
  askDiscoveryProjectName?: (defaultName: string) => Promise<string>;
  askDiscoveryCommitBranchName?: (defaultName: string) => Promise<string>;
  /**
   * Reads the org system store's `_CONNECTOR_VERCEL_TOKEN` entry. Defaults to
   * a no-op that never touches the network; the exported `vercelConnector`
   * singleton wires the real `system/systemStore.ts` lookup.
   */
  getConnectorSecret?: (name: string, opts: VercelSystemStoreCallOptions) => Promise<string | null>;
  /**
   * Asks for a NEW value of the system store entry (hidden input) and saves it
   * over the old one. Absent (the default): a rejected token only shows the
   * steps and stops; the exported `vercelConnector` singleton wires the real one.
   */
  replaceConnectorSecret?: (name: string, opts: VercelSystemStoreCallOptions) => Promise<string | null>;
  /** Waits for the person to press Enter; `false` when they abort (Ctrl-C). Used only when `replaceConnectorSecret` is set. */
  waitForEnter?: () => Promise<boolean>;
}

/** Waits for Enter on the terminal. Ctrl-C (or a closed input) is `false`. */
function defaultWaitForEnter(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.once('SIGINT', () => {
      rl.close();
      resolve(false);
    });
    rl.once('close', () => resolve(false));
    rl.question('', () => {
      resolve(true);
      rl.close();
    });
  });
}

// ── Connector entry (keep.lock metadata) ────────────────────────────────────

/**
 * The keep.lock connector entry for one vercel-imported value. Additive:
 * `vercel_project_id`, `vercel_project`, `team_id`, `env_id`,
 * `configuration_id` (when Vercel set one), plus the generic `provider`,
 * `source`, `environment`, `imported_at`, `fingerprint`.
 */
export function buildVercelConnectorEntry(
  record: VercelEnvRecord,
  value: string,
  meta: { project: { id: string; name: string }; teamId?: string; environment: string; createdAtSec: number; importedAt: string },
): ConnectorMetadata {
  return {
    provider: 'vercel',
    source: 'import',
    created_at: meta.createdAtSec,
    fingerprint: fingerprint(value),
    imported_at: meta.importedAt,
    vercel_project_id: meta.project.id,
    vercel_project: meta.project.name,
    ...(meta.teamId ? { team_id: meta.teamId } : {}),
    environment: meta.environment,
    env_id: record.id,
    ...(record.configurationId ? { configuration_id: record.configurationId } : {}),
  };
}

// ── Source resolution (token, team, project, environment, records) ──────────

interface SourceRead {
  teamId: string | undefined;
  project: { id: string; name: string; productionBranch?: string };
  environment: VercelEnvironmentInfo;
  importable: readonly VercelEnvRecord[];
  skipped: readonly VercelSkippedRecord[];
  truncated: boolean;
}

/** Runs a Vercel read; a failure becomes a coded refusal. `discovery` makes a 403 on the team or project list say discovery needs a token scoped to the whole team. */
async function guard<T>(fn: () => Promise<T>, discovery: boolean = false): Promise<{ ok: true; value: T } | Failure> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, ...mapVercelApiError(err, { discovery }) };
  }
}

/** `getProject` with a 404 as `VERCEL_PROJECT_NOT_FOUND` (checked on the typed error's code, never its text). */
async function fetchProject(client: VercelClient, idOrName: string, teamId: string | undefined): Promise<{ ok: true; project: VercelProject } | Failure> {
  try {
    return { ok: true, project: await client.getProject(idOrName, teamId) };
  } catch (err) {
    if (err instanceof VercelApiError && err.code === 'not_found') {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      return { ok: false, code: ERROR_CODES.VERCEL_PROJECT_NOT_FOUND, message: `No Vercel project ${idOrName}.` };
    }
    return { ok: false, ...mapVercelApiError(err) };
  }
}

/** Which environment a single import reads: `--environment`, else the one named like the current Capy branch. */
function chooseEnvironment(
  available: readonly VercelEnvironmentInfo[],
  requested: string | undefined,
  branch: string,
  devMode: boolean,
  promptable: boolean,
): { ok: true; environment: VercelEnvironmentInfo } | Failure {
  const names = available.map((e) => e.name).join(', ');
  const want = requested?.trim();
  if (want) {
    const hit = available.find((e) => e.name === want);
    // COPY-FLAG: new user-facing string, minimal/neutral wording.
    return hit
      ? { ok: true, environment: hit }
      : { ok: false, code: ERROR_CODES.VERCEL_ENVIRONMENT_NOT_FOUND, message: `No Vercel environment "${want}". Environments: ${names}.` };
  }
  const byBranch = available.find((e) => e.name === branch);
  // COPY-FLAG: new user-facing string, minimal/neutral wording.
  return byBranch
    ? { ok: true, environment: byBranch }
    : promptable
      ? {
          ok: false,
          code: ERROR_CODES.VERCEL_ENVIRONMENT_REQUIRED,
          message: `The current branch "${branch}" is not a Vercel environment. Pass --environment <name>. Environments: ${names}.`,
        }
      : {
        ok: false,
        code: ERROR_CODES.VERCEL_ENVIRONMENT_REQUIRED,
        message: `The current branch "${branch}" is not a Vercel environment. ${needsHumanChoice('capy connect vercel')}`,
        // Spec 3l: the choice the terminal's refusal lists, as a pick.
        elicitation: formElicitation({
          question: ENVIRONMENT_QUESTION,
          rows: [['Capy branch', branch], ['Vercel environments', names]], // COPY-FLAG
          details: { branch, environments: available.map((e) => e.name) },
          fields: [{
            name: 'environment',
            type: 'string',
            pattern: SHELL_SAFE_PATTERN,
            question: ENVIRONMENT_QUESTION,
            options: available.map((e) => ({ value: e.name, label: e.name })),
          }],
          rerun: rerunAdding(devMode, '--environment <environment>'),
        }),
      };
}

// COPY-FLAG: new user-facing string, minimal/neutral wording.
const ENVIRONMENT_QUESTION = 'Which Vercel environment:';
const TEAM_QUESTION = 'Which Vercel team:';
const PROJECT_QUESTION = 'Vercel project (id or name):';

/** The token sees several teams and none was named: the terminal's team pick, as a form (spec 3l). */
function teamRequired(failure: Failure, teams: readonly VercelTeam[], devMode: boolean): Failure {
  return {
    ...failure,
    message: `This token sees several Vercel teams (${teams.map((t) => t.slug).join(', ')}). ${needsHumanChoice('capy connect vercel')}`, // COPY-FLAG
    elicitation: formElicitation({
      question: TEAM_QUESTION,
      rows: [['Vercel teams', teams.map((t) => t.slug).join(', ')]], // COPY-FLAG
      details: { teams: teams.map((t) => ({ id: t.id, slug: t.slug })) },
      fields: [{ name: 'team', type: 'string', pattern: SHELL_SAFE_PATTERN, question: TEAM_QUESTION, options: teams.map((t) => ({ value: t.slug, label: t.slug })) }],
      rerun: rerunAdding(devMode, '--team <team>'),
    }),
  };
}

async function pickProjectArg(opts: ConnectOpts, promptable: boolean, askProject: () => Promise<string>): Promise<string | null> {
  const given = opts.project?.trim();
  if (given) return given;
  return promptable ? (await askProject()).trim() || null : null;
}

// ── --overwrite ──────────────────────────────────────────────────────────────

// COPY-FLAG: new user-facing string, minimal/neutral wording.
function overwriteConfirmMessage(plan: OverwritePlan): string {
  const lines = [
    'Overwrite local vars to match Vercel exactly?',
    plan.toImport.length > 0 ? `  Import (${plan.toImport.length}): ${plan.toImport.map((e) => e.name).join(', ')}` : null,
    plan.toReplace.length > 0 ? `  Replace (${plan.toReplace.length}): ${plan.toReplace.map((e) => e.name).join(', ')}` : null,
    plan.toClear.length > 0 ? `  Clear (${plan.toClear.length}): ${plan.toClear.join(', ')}` : null,
  ].filter((l): l is string => l !== null);
  return lines.join('\n');
}

// COPY-FLAG: new user-facing string, minimal/neutral wording.
const keptNote = (kept: readonly unknown[] | undefined): string => (kept && kept.length > 0 ? `, ${kept.length} kept` : '');

// COPY-FLAG: new user-facing string, minimal/neutral wording.
export function discoveryConfirmMessage(folders: readonly DiscoveryPlanFolder[], overwrite: boolean, environmentFilter?: readonly string[]): string {
  const totalSteps = folders.reduce((n, f) => n + f.environments.length, 0);
  const filterNote = environmentFilter && environmentFilter.length > 0 ? ` (--environment ${environmentFilter.join(',')})` : '';
  const header = `Run ${totalSteps} step(s) across ${folders.length} folder(s) from Vercel${overwrite ? ' (--overwrite)' : ''}${filterNote}?`;
  const rows = folders.flatMap((f) => [
    `  ${f.folder || '.'} (${f.projectName})${f.initialized ? '' : ' — capy (init)'}`,
    ...orderEnvironments(f.environments).map((e) => {
      const checkoutCmd = e.branchExists === true ? `capy checkout ${branchNameOf(e)}` : `capy checkout -b ${branchNameOf(e)}`;
      const importCmd = `capy connect vercel --project ${e.serviceId} --environment ${e.environmentName}${overwrite || e.willAutoOverwrite ? ' --overwrite' : ''}`;
      return `    ${checkoutCmd} && ${importCmd}  (${e.variableCount} var(s), ${e.skippedCount} skipped${keptNote(e.kept)})${e.willAutoOverwrite && !overwrite ? ' [auto-overwrite]' : ''}`;
    }),
  ]);
  return [header, ...rows].join('\n');
}

// ── Connector ────────────────────────────────────────────────────────────────

export function createVercelConnector(deps: VercelConnectorDeps = {}): ConnectorModule {
  const cwd = () => deps.cwd ?? process.cwd();
  const now = deps.now ?? (() => new Date());
  const env = () => deps.env ?? process.env;
  const confirm = deps.confirm ?? defaultConfirm;
  const selectVars = deps.selectVars ?? defaultSelectVars;
  const pickTeam = deps.pickTeam ?? defaultPickTeam;
  const askProject = deps.askProject ?? defaultAskProject;
  const pickCollisionWinner = deps.pickCollisionWinner ?? defaultPickCollisionWinner;
  const askExistingOrNewProject = deps.askExistingOrNewProject ?? defaultAskExistingOrNewProject;
  const askDiscoveryProjectName = deps.askDiscoveryProjectName ?? defaultAskDiscoveryProjectName;
  const askDiscoveryCommitBranchName = deps.askDiscoveryCommitBranchName ?? defaultAskDiscoveryCommitBranchName;

  /** Where to get a token: the page, the Scope instruction, and the team's slug when `--team` names it. */
  const tokenHelp = (opts: ConnectOpts) => keyHelpFields(vercelKeyHelp(VERCEL_CONNECTOR_SECRET_NAME, { team: opts.team }));

  /** The token, then a client — or the coded refusal. Resolved BEFORE any Vercel request, so a missing token means zero requests. */
  const openClient = async (
    orgId: string,
    opts: ConnectOpts,
    interactive: boolean,
  ): Promise<{ ok: true; client: VercelClient; tokenEnv: string; tokenSource: VercelTokenSource } | Failure> => {
    const tokenEnv = opts.tokenEnv?.trim() || DEFAULT_VERCEL_TOKEN_ENV;
    // `--json` and `--dry-run` each suppress ONLY the system store's hidden
    // prompt: a raw terminal prompt must not be interleaved with machine
    // output, or save a key as a preview's side effect.
    const mayPrompt = vercelSecretsMayPrompt(interactive, !!opts.json || !!opts.dryRun);
    const resolved = await resolveVercelToken({
      tokenEnv,
      env: env(),
      interactive: mayPrompt,
      orgId,
      devMode: opts.devMode,
      getConnectorSecret: deps.getConnectorSecret,
      ...(teamSlugOf(opts.team) ? { helpTeam: teamSlugOf(opts.team) } : {}),
    });
    if (!resolved.ok) {
      const { reason } = describeVercelTokenProblem(resolved.code, tokenEnv);
      return { ok: false, code: resolved.code, message: `${reason}.`, ...tokenHelp(opts) };
    }
    return {
      ok: true,
      tokenEnv,
      tokenSource: resolved.source,
      client: createVercelClient(resolved.value, { fetch: deps.fetch, sleep: deps.sleep }),
    };
  };

  /** Whether a rejected token can be replaced right here: a person at a terminal, a store-held token, and the means to ask. */
  const canReplaceToken = (opts: ConnectOpts, interactive: boolean, tokenSource: VercelTokenSource): boolean =>
    !!deps.replaceConnectorSecret &&
    tokenSource === 'system' &&
    vercelSecretsMayPrompt(interactive, !!opts.json || !!opts.dryRun);

  /**
   * A token problem stops the run. At a terminal: say why and list the two
   * steps, wait for Enter, ask for a new token (saved over the old one) and
   * run again from the token step. One press, one retry: a token that fails
   * again shows the steps again and waits again. Anywhere else (or Ctrl-C):
   * the same coded refusal, with the steps in `remedy`.
   */
  const withTokenRecovery = async <T extends ImportOutcome | DiscoveryOutcome>(
    orgId: string,
    opts: ConnectOpts,
    interactive: boolean,
    run: (opened: { client: VercelClient; tokenEnv: string }) => Promise<T>,
  ): Promise<T> => {
    const opened = await openClient(orgId, opts, interactive);
    if (!opened.ok) return opened as T;
    const outcome = await run(opened);
    if (outcome.ok || !isTokenProblem(outcome.code) || !canReplaceToken(opts, interactive, opened.tokenSource)) return outcome;

    // The reason line is the refusal's own message; the two steps are approved copy.
    console.error(`\n  ${outcome.message}`);
    console.error(formatKeyHelp(vercelTokenProblemHelp(VERCEL_CONNECTOR_SECRET_NAME, { pressEnter: true })));
    if (!(await (deps.waitForEnter ?? defaultWaitForEnter)())) return outcome;

    const replaced = await replaceToken(orgId, opts);
    if (!replaced.ok) return replaced as T;
    return withTokenRecovery(orgId, opts, interactive, run);
  };

  /** The store's hidden prompt for a new token. A refusal (not an admin, …) is returned with its own code; an empty answer saves nothing and stops. */
  const replaceToken = async (orgId: string, opts: ConnectOpts): Promise<{ ok: true } | Failure> => {
    try {
      const saved = await deps.replaceConnectorSecret!(VERCEL_CONNECTOR_SECRET_NAME, {
        orgId,
        interactive: true,
        devMode: opts.devMode,
        ...(teamSlugOf(opts.team) ? { helpTeam: teamSlugOf(opts.team) } : {}),
      });
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      return saved ? { ok: true } : { ok: false, code: ERROR_CODES.VERCEL_TOKEN_MISSING, message: 'No token was entered. Nothing was changed.' };
    } catch (err) {
      return { ok: false, code: storeRefusalCode(err), message: err instanceof Error ? err.message : String(err) };
    }
  };

  /**
   * Team scope: `--team` looked up on its own (never the whole team list,
   * which a token scoped to one team may not read — see `resolveNamedTeam`);
   * otherwise the token's only team, a pick (only when this run can ask), or
   * a coded refusal. A single import passes its `--project` along for when
   * Vercel refuses even the one team; under discovery `--project` only picks
   * a collision winner, so it is not passed.
   */
  const chooseTeam = async (
    client: VercelClient,
    opts: ConnectOpts,
    promptable: boolean,
    discovery: boolean = false,
  ): Promise<{ ok: true; teamId: string | undefined; teamSlug?: string } | Failure> => {
    const named = opts.team?.trim();
    if (named) return resolveNamedTeam(client, named, discovery ? undefined : opts.project?.trim() || undefined);
    const teams = await guard(() => client.listTeams(), discovery);
    if (!teams.ok) return teams;
    const team = await resolveTeam(teams.value, opts.team, promptable ? pickTeam : null);
    if (!team.ok && team.code === ERROR_CODES.VERCEL_TEAM_REQUIRED) return teamRequired(team, teams.value, !!opts.devMode);
    return team;
  };

  const readSource = async (
    client: VercelClient,
    ctx: ResolvedContext,
    opts: ConnectOpts,
    promptable: boolean,
  ): Promise<({ ok: true } & SourceRead) | Failure> => {
    // Discovery's per-environment call hands over the team and project it
    // already resolved; a plain import resolves both here.
    const team = opts.vercelTeam ? { ok: true as const, teamId: opts.vercelTeam.id } : await chooseTeam(client, opts, promptable);
    if (!team.ok) return team;

    const projectInfo = opts.vercelProject
      ? ({ ok: true, project: opts.vercelProject } as const)
      : await resolveProjectInfo(client, opts, promptable, team.teamId);
    if (!projectInfo.ok) return projectInfo;

    const custom = await guard<readonly VercelCustomEnvironment[]>(() => client.listCustomEnvironments(projectInfo.project.id, team.teamId));
    if (!custom.ok) return custom;
    const chosen = chooseEnvironment(availableEnvironments(custom.value), opts.environment, ctx.branch, !!opts.devMode, promptable);
    if (!chosen.ok) return chosen;
    const list = await guard(() => client.listEnvs(projectInfo.project.id, team.teamId));
    if (!list.ok) return list;

    const plan = buildEnvironmentPlans(list.value.envs, custom.value).find((p) => p.environment.name === chosen.environment.name);
    return {
      ok: true,
      teamId: team.teamId,
      project: projectInfo.project,
      environment: chosen.environment,
      importable: plan?.importable ?? [],
      skipped: plan?.skipped ?? [],
      truncated: list.value.truncated,
    };
  };

  const resolveProjectInfo = async (
    client: VercelClient,
    opts: ConnectOpts,
    promptable: boolean,
    teamId: string | undefined,
  ): Promise<{ ok: true; project: { id: string; name: string; productionBranch?: string } } | Failure> => {
    const arg = await pickProjectArg(opts, promptable, askProject);
    if (!arg) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      return {
        ok: false,
        code: ERROR_CODES.VERCEL_PROJECT_REQUIRED,
        message: `No Vercel project. ${needsHumanChoice('capy connect vercel')}`,
        // Spec 3l: the terminal's typed question, as a form.
        elicitation: formElicitation({
          question: PROJECT_QUESTION,
          rows: [['Vercel project', 'to choose']], // COPY-FLAG
          details: {},
          fields: [{ name: 'project', type: 'string', pattern: SHELL_SAFE_PATTERN, question: PROJECT_QUESTION }],
          rerun: rerunAdding(!!opts.devMode, '--project <project>'),
        }),
      };
    }
    const found = await fetchProject(client, arg, teamId);
    if (!found.ok) return found;
    const productionBranch = found.project.link?.productionBranch;
    return { ok: true, project: { id: found.project.id, name: found.project.name, ...(productionBranch ? { productionBranch } : {}) } };
  };

  /** `--overwrite`'s own run: plan from Vercel's FULL readable set (never `--var`-restricted), confirm, return the outcome for the caller to write. */
  const runOverwriteImport = async (a: {
    ctx: ResolvedContext;
    opts: ConnectOpts;
    source: SourceRead;
    importSource: VercelImportSource;
    client: VercelClient;
    promptable: boolean;
    dryRun: boolean;
  }): Promise<ImportOutcome> => {
    const { ctx, opts, source, importSource, client, promptable, dryRun } = a;
    const values = await guard(() => resolveEnvValues(client, source.project.id, source.teamId, source.importable));
    if (!values.ok) return values;
    const fullCandidates = values.value.entries.map((e) => ({ name: e.record.key, value: e.value }));
    // A name Vercel HAS but will not show us (sensitive, scoped, empty, …) is
    // never cleared locally just because it is unreadable.
    const unreadable = [...source.skipped, ...values.value.empty, ...values.value.undecrypted, ...values.value.notFound];
    const protectedNames = unreadable.map((s) => s.name);
    const plan = computeOverwritePlan(fullCandidates, protectedNames, ctx.localPlaintext);
    const warnings = truncationWarnings(source);

    const hasWrite = plan.toClear.length > 0 || plan.toReplace.length > 0 || plan.toImport.length > 0;
    if (!dryRun && hasWrite) {
      if (promptable && !opts.yes) {
        const proceed = await confirm(overwriteConfirmMessage(plan), false);
        if (!proceed) {
          return { ok: true, source: importSource, imported: [], cleared: [], replacedNames: [], unchanged: plan.unchanged, skipped: [], warnings };
        }
      } else if (!promptable && !opts.yes) {
        // COPY-FLAG: new user-facing string, minimal/neutral wording.
        return {
          ok: false,
          code: ERROR_CODES.VERCEL_CONFIRMATION_REQUIRED,
          message: needsHumanYes('capy connect vercel --overwrite'),
          elicitation: confirmFromTerminalMessage(overwriteConfirmMessage(plan), !!opts.devMode, {
            import: plan.toImport.map((e) => e.name), replace: plan.toReplace.map((e) => e.name), clear: [...plan.toClear],
          }),
        };
      }
    }

    const importedAt = now().toISOString();
    const createdAtSec = Math.floor(now().getTime() / 1000);
    const recordByName = new Map(values.value.entries.map((e) => [e.record.key, e.record] as const));
    const entryFor = (name: string, value: string) => importedEntry(recordByName.get(name)!, name, value, source, createdAtSec, importedAt);
    const written = [...plan.toImport, ...plan.toReplace].map(({ name, value }) => entryFor(name, value));
    const unchangedEntries = plan.unchanged.map((name) => entryFor(name, fullCandidates.find((c) => c.name === name)!.value));
    // A name Vercel will not give back, with no value here, is a placeholder; one that has a local value keeps it and is reported as kept.
    const split = splitPlaceholders(unreadable, new Set(Object.keys(ctx.localPlaintext)), new Set(fullCandidates.map((c) => c.name)));
    return {
      ok: true,
      source: importSource,
      imported: written,
      cleared: plan.toClear,
      replacedNames: plan.toReplace.map((e) => e.name),
      unchanged: plan.unchanged,
      unchangedEntries,
      // The names Vercel has but will not show are reported too (`kept`, or
      // `placeholders` when Capy has no value): an overwrite leaves them alone.
      skipped: split.skips.map(toImportSkip),
      placeholders: split.placeholders,
      kept: split.kept,
      warnings,
    };
  };

  /** Everything after the client exists: read the source, plan, classify, return the outcome. */
  const importFrom = async (ctx: ResolvedContext, opts: ConnectOpts, client: VercelClient, interactive: boolean): Promise<ImportOutcome> => {
    // A dry run changes nothing; `--json` never has a prompt interleaved.
    const dryRun = !!opts.dryRun;
    const promptable = interactive && !opts.json;

    const source = await readSource(client, ctx, opts, promptable);
    if (!source.ok) return source;

    const importSource: VercelImportSource = {
      kind: 'vercel',
      projectId: source.project.id,
      projectName: source.project.name,
      ...(source.teamId ? { teamId: source.teamId } : {}),
      environment: source.environment.name,
    };

    if (opts.overwrite) {
      return runOverwriteImport({ ctx, opts, source, importSource, client, promptable, dryRun });
    }

    const restrict = parseVarList(opts.var);
    const restricted = source.importable.filter((r) => !restrict || restrict.includes(r.key));
    const values = await guard(() => resolveEnvValues(client, source.project.id, source.teamId, restricted));
    if (!values.ok) return values;
    const candidates = values.value.entries.map((e) => ({ name: e.record.key, value: e.value }));

    // A dry run previews the WHOLE plan rather than a hand-picked subset.
    const selectedNames = restrict || !promptable || dryRun ? candidates.map((c) => c.name) : await selectVars(candidates.map((c) => c.name));
    const selected = candidates.filter((c) => selectedNames.includes(c.name));

    const { unchanged, skipped: conflictSkipped, toImport, wouldAsk } = await classifyImportCandidates(selected, ctx.localPlaintext, {
      dryRun,
      interactive: promptable,
      confirm,
      providerLabel: 'Vercel',
    });

    const importedAt = now().toISOString();
    const createdAtSec = Math.floor(now().getTime() / 1000);
    const recordByName = new Map(values.value.entries.map((e) => [e.record.key, e.record] as const));
    const entryFor = (name: string, value: string) => importedEntry(recordByName.get(name)!, name, value, source, createdAtSec, importedAt);
    const imported = toImport.map(({ name, value }) => entryFor(name, value));
    // A re-import over a name whose value already matches still refreshes
    // its connector metadata — never populated under a dry run.
    const unchangedEntries = dryRun ? [] : unchanged.map((name) => entryFor(name, selected.find((c) => c.name === name)!.value));

    const inScope = (name: string): boolean => !restrict || restrict.includes(name);
    // A name Vercel will not give back, with no value here, is a placeholder on this branch; one that has a value keeps it and is reported as kept.
    const split = splitPlaceholders(
      [...source.skipped, ...values.value.empty, ...values.value.undecrypted, ...values.value.notFound].filter((s) => inScope(s.name)),
      new Set(Object.keys(ctx.localPlaintext)),
      new Set(candidates.map((c) => c.name)),
    );
    const skipped: readonly ImportSkip[] = [...split.skips.map(toImportSkip), ...conflictSkipped];

    return {
      ok: true,
      source: importSource,
      imported,
      unchanged,
      unchangedEntries,
      skipped,
      placeholders: split.placeholders,
      kept: split.kept,
      warnings: truncationWarnings(source),
      ...(dryRun ? { wouldAsk } : {}),
    };
  };

  /** Everything after the client exists: resolve the team, build the plan, apply it. */
  const discoverFrom = async (
    ctx: DiscoveryContext,
    opts: ConnectOpts,
    client: VercelClient,
    tokenEnv: string,
    interactive: boolean,
    choices: readonly EnvironmentBranchChoice[],
  ): Promise<DiscoveryOutcome> => {
    const dryRun = !!opts.dryRun;
    const promptable = interactive && !opts.json;

    const team = await chooseTeam(client, opts, promptable, true);
    if (!team.ok) return team;

    const scan = findCandidateReposResult(cwd(), CONNECTOR_DISCOVERY_CODES);
    const environmentFilter = parseVarList(opts.environment) ?? undefined;
    const built = await guard(() =>
      buildVercelDiscoveryPlan(
        client,
        team.teamId,
        scan.repos as readonly CandidateRepo[],
        { peekLocalKeep: peekLocalKeepForFolder, listServerBranches: (projectId) => ctx.serviceClient.listBranches(projectId) },
        environmentFilter,
        undefined,
        choices,
      ),
      true,
    );
    if (!built.ok) return built;
    const plan: DiscoveryPlan = {
      ...built.value,
      unreadableRepos: scan.unreadable,
      ...(team.teamId ? { team: { id: team.teamId, ...(team.teamSlug ? { slug: team.teamSlug } : {}) } } : {}),
    };

    const requestedEnvironments = choices.length > 0 ? choices.map((c) => c.environment) : environmentFilter;
    if (requestedEnvironments) {
      const unknown = requestedEnvironments.filter((name) => !plan.allEnvironmentNames.includes(name));
      if (unknown.length > 0) {
        return {
          ok: false,
          code: ERROR_CODES.VERCEL_ENVIRONMENT_NOT_FOUND,
          // COPY-FLAG: new user-facing string, minimal/neutral wording.
          message: `No such environment(s): ${unknown.join(', ')}. Environments found: ${plan.allEnvironmentNames.join(', ') || '(none)'}.`,
        };
      }
    }

    if (dryRun) {
      // A dry run never asks for a branch name either; the DEFAULT is what it previews.
      const commits = commitPreviewForFolders(plan.folders, defaultDiscoveryCommitBranchName(new Date(), 'vercel'), CONNECTOR_DISCOVERY_CODES, VERCEL_COMMIT_MESSAGE);
      return { ok: true, dryRun: true, plan, ...(commits.length > 0 ? { commits } : {}) };
    }

    // `--project` under `--discover` is the collision-winner hint (an id or a name), not an import source.
    const preferredServiceId = preferredProjectId(plan, opts.project);
    const resolution = await resolveCollisions(orderEnvironments(plan.collisions), {
      preferredServiceId,
      interactive: promptable,
      askWinner: pickCollisionWinner,
    });
    if (!resolution.ok) {
      return {
        ok: false,
        code: ERROR_CODES.VERCEL_MAPPING_COLLISION,
        // COPY-FLAG: new user-facing string, minimal/neutral wording.
        message: 'Several Vercel projects map to the same folder + branch. Pass --project to pick one, or run this interactively.',
      };
    }

    const resolvedFolders = applyCollisionResolutions(plan.folders, resolution.resolutions);
    if (resolvedFolders.length === 0) return { ok: true, dryRun: false, plan, applied: [] };

    // A real run never writes without a yes: `--yes` skips the ask regardless of TTY.
    if (promptable && !opts.yes) {
      const proceed = await confirm(discoveryConfirmMessage(resolvedFolders, !!opts.overwrite, environmentFilter), false);
      if (!proceed) return { ok: true, dryRun: false, plan, applied: [], cancelled: true };
    } else if (!promptable && !opts.yes) {
      // COPY-FLAG: new user-facing string, minimal/neutral wording.
      return {
        ok: false,
        code: ERROR_CODES.VERCEL_CONFIRMATION_REQUIRED,
        message: needsHumanYes('capy connect vercel --discover'),
        elicitation: confirmFromTerminalMessage(discoveryConfirmMessage(resolvedFolders, !!opts.overwrite, environmentFilter), !!opts.devMode, {
          folders: resolvedFolders.map((f) => f.folder || '.'),
        }),
      };
    }

    const trackedFolders = resolvedFolders.filter(tracksDiscoveryFolder);
    const commitBranchName =
      trackedFolders.length > 0 && promptable && !opts.yes
        ? await askDiscoveryCommitBranchName(defaultDiscoveryCommitBranchName(new Date(), 'vercel'))
        : defaultDiscoveryCommitBranchName(new Date(), 'vercel');

    // Snapshotted BEFORE any write, per repo, so the commit step can tell
    // "discovery made this change" from "already dirty before the run".
    const beforeStatusByRepo = new Map(
      [...new Set(trackedFolders.map((f) => f.repoDir))].map((repoDir) => {
        const paths = trackedFolders.filter((f) => f.repoDir === repoDir).flatMap((f) => discoveryCommitPathsFor(f.folder));
        return [repoDir, snapshotPathStatus(repoDir, paths)] as const;
      }),
    );

    // Same snapshot-once rule as Dokploy's non-interactive `--yes` auto-create.
    const existingProjectsSnapshot: ExistingProjectsSnapshot | undefined =
      !promptable && !!opts.yes ? await listOrgProjectsOrUnavailable(ctx.serviceClient) : undefined;
    const sameRunNameCollisions: ReadonlySet<string> = !promptable && !!opts.yes ? computeSameRunNameCollisions(resolvedFolders) : new Set();

    const sequenceDeps = buildRealDiscoverySequenceDeps(ctx, connector.import!, {
      noPush: !!opts.noPush,
      interactive: promptable,
      json: !!opts.json,
      yes: !!opts.yes,
      codes: CONNECTOR_DISCOVERY_CODES,
      // Discovery never prompts: a folder that differs from Capy is reported (its rows and `conflict_id`), not asked.
      gate: { devMode: opts.devMode, json: true, nonTty: true, conflictFlags: opts.conflictFlags },
      syncFolder: deps.syncFolder ?? syncFolder,
      importOptsFor: (env, projectName, folderPath) => ({
        project: env.serviceId,
        vercelProject: { id: env.serviceId, name: projectName, ...(env.gitBranch ? { productionBranch: env.gitBranch } : {}) },
        vercelTeam: { id: team.teamId },
        environment: env.environmentName,
        tokenEnv,
      }),
      askExistingOrNewProject,
      askProjectName: askDiscoveryProjectName,
      existingProjectsSnapshot,
      sameRunNameCollisions,
    });
    const applied = await runDiscoverySequences(resolvedFolders, { overwrite: !!opts.overwrite }, sequenceDeps);
    const commits = commitForAppliedRepos(applied, beforeStatusByRepo, commitBranchName, CONNECTOR_DISCOVERY_CODES, VERCEL_COMMIT_MESSAGE);
    return { ok: true, dryRun: false, plan, applied, ...(commits.length > 0 ? { commits } : {}) };
  };

  const connector: ConnectorModule = {
    name: 'vercel',
    // COPY-FLAG: new user-facing string, minimal/neutral wording.
    description: 'One-time import of env vars from a Vercel project',
    kind: 'import',
    displayName: 'Vercel',
    inputRefusals: [
      ERROR_CODES.VERCEL_CONFIRMATION_REQUIRED,
      ERROR_CODES.VERCEL_TEAM_REQUIRED,
      ERROR_CODES.VERCEL_PROJECT_REQUIRED,
      ERROR_CODES.VERCEL_ENVIRONMENT_REQUIRED,
    ],
    acceptsImportEnvironments: true,

    // Never reached: `connectCommand.ts` routes `kind === 'import'` to import().
    async connect(): Promise<ConnectResult> {
      throw new Error('vercel is import-only; connectCommand should have routed to import() instead.');
    },
    async rotate(): Promise<RotateResult> {
      throw new Error('vercel is import-only; rotateCommand should have refused before calling rotate().');
    },

    async import(ctx: ResolvedContext, opts: ConnectOpts): Promise<ImportOutcome> {
      // `--import-environment` chooses what discovery plans; a single import has no plan. Refused before any request.
      if ((opts.importEnvironments ?? []).length > 0) {
        // COPY-FLAG: new user-facing string, minimal/neutral wording.
        return { ok: false, code: ERROR_CODES.VERCEL_IMPORT_ENVIRONMENT_NOT_APPLICABLE, message: '--import-environment only applies under --discover.' };
      }
      const interactive = isInteractive(opts.nonTty);

      return withTokenRecovery(ctx.orgId, opts, interactive, (opened) => importFrom(ctx, opts, opened.client, interactive));
    },

    /**
     * `capy connect vercel --discover`: find every Vercel project whose git
     * link matches a repo reachable from `cwd`, then run Dokploy discovery's
     * own sequence (`runDiscoverySequences`) over the plan. See
     * `vercelDiscovery.ts`.
     */
    async discover(ctx: DiscoveryContext, opts: ConnectOpts): Promise<DiscoveryOutcome> {
      const interactive = isInteractive(opts.nonTty);

      // The option's own text is checked first: a refusal here has made no request and changed nothing.
      const parsed = parseEnvironmentChoices(opts.importEnvironments ?? []);
      if (!parsed.ok) return parsed;
      const conflict = optionConflict(parsed.choices, opts.environment);
      if (conflict) return conflict;

      return withTokenRecovery(ctx.orgId, opts, interactive, (opened) =>
        discoverFrom(ctx, opts, opened.client, opened.tokenEnv, interactive, parsed.choices),
      );
    },

    reportDiscovery: reportVercelDiscovery,
  };
  return connector;
}

// ── small helpers ───────────────────────────────────────────────────────────

/** A token problem the person can fix with a new token: rejected (401), or valid without access (403). */
function isTokenProblem(code: string): boolean {
  return code === ERROR_CODES.VERCEL_AUTH_FAILED || code === ERROR_CODES.VERCEL_NO_ACCESS;
}

/** A typed store error (`CapyError`-shaped: `{code: string}`) as its code, never its text. */
function storeRefusalCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : ERROR_CODES.VERCEL_TOKEN_MISSING;
}

/**
 * Splits what Vercel would not give back. A name whose reason is "has a value, not readable" is:
 *   - a placeholder, when Capy has no value for it;
 *   - kept (the Capy value is left untouched), when Capy has one and it is not being replaced;
 * everything else stays a skip. `local` is every name with a value in Capy; `importing` is every name that is
 * being given a value by this run (a name in both is not "kept": its value is not guaranteed to stay).
 */
function splitPlaceholders(
  unreadable: readonly VercelSkippedRecord[],
  local: ReadonlySet<string>,
  importing: ReadonlySet<string>,
): { placeholders: readonly ImportPlaceholder[]; kept: readonly ImportKept[]; skips: readonly VercelSkippedRecord[] } {
  const outcomeOf = (s: VercelSkippedRecord): 'placeholder' | 'kept' | 'skip' => {
    if (!isPlaceholderReason(s.reason)) return 'skip';
    if (importing.has(s.name)) return 'skip';
    return local.has(s.name) ? 'kept' : 'placeholder';
  };
  const firstOfName = (s: VercelSkippedRecord, i: number, all: readonly VercelSkippedRecord[]): boolean => all.findIndex((o) => o.name === s.name) === i;
  const inGroup = (group: 'placeholder' | 'kept' | 'skip') => unreadable.filter((s) => outcomeOf(s) === group);
  return {
    placeholders: inGroup('placeholder')
      .filter(firstOfName)
      .map((s): ImportPlaceholder => ({ name: s.name, code: s.reason, provider: 'vercel' })),
    kept: inGroup('kept')
      .filter(firstOfName)
      .map((s): ImportKept => ({ name: s.name, code: ERROR_CODES.CAPY_VALUE_KEPT, reason: s.reason })),
    skips: inGroup('skip'),
  };
}

const toImportSkip = (s: VercelSkippedRecord): ImportSkip => ({ name: s.name, code: s.reason, ...(s.gitBranch ? { gitBranch: s.gitBranch } : {}) });

function truncationWarnings(source: SourceRead): readonly ImportWarning[] {
  // The env list documents no paging parameter, so a "next page" it reports cannot be fetched: say so rather than import silently partial.
  return source.truncated ? [{ code: 'VERCEL_ENV_LIST_TRUNCATED', names: [] }] : [];
}

function importedEntry(
  record: VercelEnvRecord,
  name: string,
  value: string,
  source: SourceRead,
  createdAtSec: number,
  importedAt: string,
): { varName: string; value: string; entry: ConnectorMetadata } {
  return {
    varName: name,
    value,
    entry: buildVercelConnectorEntry(record, value, {
      project: source.project,
      teamId: source.teamId,
      environment: source.environment.name,
      createdAtSec,
      importedAt,
    }),
  };
}

/** `--project` (id or name) → the id of a project in the plan, else the raw value. */
function preferredProjectId(plan: DiscoveryPlan, project: string | undefined): string | undefined {
  const want = project?.trim();
  if (!want) return undefined;
  const ids = plan.folders.flatMap((f) => f.environments.map((e) => ({ id: e.serviceId, name: f.projectName })));
  return ids.find((p) => p.id === want || p.name === want)?.id ?? want;
}

/**
 * The real system-store read for the import direction: `_CONNECTOR_VERCEL_TOKEN`,
 * borrowing from `_TARGET_VERCEL_TOKEN` (the deploy side) the same way Dokploy's does.
 * Also what `capy deploy vercel --discover` reads, since discovery only reads Vercel.
 */
export async function vercelConnectorSecret(name: string, opts: VercelSystemStoreCallOptions): Promise<string | null> {
  const { getDirectionalConnectorSecret } = await import('../../system/systemStore');
  return getDirectionalConnectorSecret(name, VERCEL_TARGET_SECRET_NAME, {
    ...opts,
    missingWithFallbackCode: ERROR_CODES.VERCEL_CONNECTOR_KEY_MISSING,
  });
}

/** The real store prompt that replaces `_CONNECTOR_VERCEL_TOKEN` with a new token (owners/admins only). */
export async function vercelReplaceConnectorSecret(name: string, opts: VercelSystemStoreCallOptions): Promise<string | null> {
  const { replaceConnectorSecret } = await import('../../system/systemStore');
  return replaceConnectorSecret(name, opts);
}

/**
 * The `capy connect vercel` production instance — the only place this file
 * wires the org system store for real (every other construction, including
 * every test, gets the safe env-only default — see `VercelConnectorDeps`).
 */
export const vercelConnector: ConnectorModule = createVercelConnector({
  getConnectorSecret: vercelConnectorSecret,
  replaceConnectorSecret: vercelReplaceConnectorSecret,
});
