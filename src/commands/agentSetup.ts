/**
 * Bare `capy` in a folder that is not a Capy project yet, with nobody to ask (agent mode: `--json`, `--non-tty`, or
 * stdin that is not a terminal).
 *
 * It reads first (the session, the organizations, the organization's projects, the folder's `.env`) and then does one
 * of two things:
 *   - questions are left: it refuses once with `INIT_INPUT_REQUIRED` (exit 3) and one form that carries every
 *     unanswered question (`setupForm.ts`). Nothing is created and nothing is written.
 *   - everything is answered (by flags): it validates the answers against the service again, then creates the
 *     project, links the folder (keep.lock) straight away, creates the first branch, and pushes the `.env`.
 *
 * Linking right after the project exists is what makes a failed run resumable: the link also leaves a pending-setup
 * marker in the folder's `.capy` sync state (org, project, first branch, protection). The same command, run again in
 * a folder whose marker names the project keep.lock names, with answers that agree with the marker, finishes what is
 * missing instead of creating a second project (`agentResume`). The last step clears the marker. A linked folder with
 * no marker is a healthy project: its setup flags change nothing.
 *
 * Every refusal is coded and every decision keys on a code, a status or a typed field, never on message text. JSON goes
 * to stdout and prose to stderr. No value from the `.env` is ever written to either: names and counts only.
 */
import { signInCommand, signInRemedy } from '../auth/signInCopy';
import { GITIGNORE_NOT_COMMITTED, type InitialKeepCommit } from '../git/setupKeep';
import type { AgentGitAction } from '../git/setupPullRequest';
import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { basename, dirname } from 'path';
import { isGitRepo } from '../deploy/git';
import { tracksKeepLock } from '../git/keepTracking';
import { projectSubfolders } from '../ui/projectSetup';
import type { AuthResult, CliOptions, KeepFile, PendingSetup, ProjectInitResult, ProjectState, SetupOptions } from '../types/index';
import { CapyError, ERROR_CODES, setSyncKeepHash } from '../types/index';
import { STEP_FAILURE_COPY, stepFailure, type StepFailure } from '../core/stepFailure';
import type { AuthService } from '../auth/authService';
import { silentAuthFailureMessage } from '../auth/authService';
import type { ServiceClient } from '../service/serviceClient';
import type { ProjectManager } from '../core/projectManager';
import type { FileManager } from '../files/fileManager';
import { SyncEngine } from '../sync/syncEngine';
import { hasOrgKey, resolveProjectKey, type KeyServiceOps } from '../crypto/keyResolver';
import { excludeSystemProject } from '../system/reservedProjectName';
import { hasUsableOrgKeys } from '../config/globalConfig';
import { orgKeyMissingMessage, orgKeyMissingNextCommand } from '../core/orgKeyMissing';
import { givenSetupFlags, pendingDisagreements, pendingSetupOf } from '../core/pendingSetup';
import {
  answerProblem,
  chooseOrg,
  chooseProject,
  hasGaps,
  NEW_PROJECT,
  newProjectGaps,
  orgChoiceProblem,
  projectChoiceProblem,
  type OrgRef,
  type Problem,
  type ProjectRef,
} from '../core/initPlan';
import { EXIT_NEEDS_INPUT } from '../ui/interactive';
import { refusalFor, settle, type Refusal } from './projectLifecycleCommand';
import { binName } from './binName';
import { PROTECTED_YES, createRefusalFor, existingProjectNamed, suggestedName } from './projectCreateCommand';
import type { ElicitationForm } from '../ui/elicitation';
import { SHARE_NO, SHARE_YES, setupForm, type EncryptQuestion } from './setupForm';
import { SETUP_COPY } from '../core/setupCopy';
import { YES, NOT_NOW_MESSAGE, choiceFitProblem, fittingChoices, offeredChoices, typedSetUp, type SetupChoice } from '../core/setupChoice';
import { folderScriptPlan, runReport, wireScripts, type WiredScripts } from '../core/runScripts';

/** The result of a push of the `.env`, as `CapyCommand.pushAndEncryptLocalEnv` reports it. */
export type PushOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: unknown; readonly pushedToKeep: boolean; readonly backupWritten: boolean; readonly envRewritten: boolean };

/** What agent-mode setup needs from `CapyCommand`; its own members, handed over so the logic is not copied. */
export interface AgentSetupDeps {
  readonly options: CliOptions;
  /** True under `capy-dev`: the commands handed to the agent name that binary. */
  readonly devMode?: boolean;
  readonly authService: AuthService;
  readonly serviceClient: ServiceClient;
  readonly projectManager: ProjectManager;
  readonly fileManager: FileManager;
  readonly keyServiceOps: KeyServiceOps;
  /** Decrypts `.env` entries that are already encrypted (and refuses, by name, any that belong to another project). */
  readonly decryptLocalEnv: (raw: Readonly<Record<string, string>>, key: string) => Record<string, string>;
  readonly pushEnv: (
    localEnv: Readonly<Record<string, string>>,
    key: string,
    branch: string,
    keep: KeepFile,
    project: ProjectInitResult,
    auth: AuthResult,
    /** False when the human chose "Skip for now": the values are sent, the .env gets only its header. */
    encrypt: boolean,
  ) => Promise<PushOutcome>;
  /** Sets keep.lock's Git tracking before the first write: `share` commits it, otherwise it stays in this folder only. */
  readonly configureFolder: (share: boolean) => void;
  /**
   * CAP-954: once the setup is done and the folder shares it through Git, readies keep.lock and the .gitignore and says
   * what the agent commits and opens as a pull request itself. Capy runs no git commit, push or gh in agent mode.
   */
  readonly prepareSharedSetup: (prAnswer?: string) => PreparedSharedSetup;
  readonly installGitHooks: () => void;
}

/** What setup ends with: a refusal to print (and exit with), or a result to print. */
export type AgentOutcome =
  | { readonly kind: 'refusal'; readonly refusal: Refusal }
  | { readonly kind: 'done'; readonly result: Readonly<Record<string, unknown>> };

const refusalOutcome = (refusal: Refusal): AgentOutcome => ({ kind: 'refusal', refusal });

/** A rule that was broken: exit 1, except a choice only the person can make (several organizations of one name), which is exit 3. */
const problemOutcome = (problem: Problem): AgentOutcome =>
  refusalOutcome({
    code: problem.code,
    message: problem.message,
    exitCode: problem.code === ERROR_CODES.ORG_SELECTION_REQUIRED ? EXIT_NEEDS_INPUT : 1,
    ...(problem.extra === undefined ? {} : { extra: problem.extra }),
  });

/** The folder's `.env`: whether there is one and how many variables it holds. Never a name or a value. */
interface EnvFacts {
  readonly exists: boolean;
  readonly variables: number;
  /** The .env is committed to Git, so its plaintext values stay in Git history after it is encrypted (run 18). */
  readonly trackedInGit?: boolean;
}

/** Whether Git tracks `path`. False outside a repository, or when git is missing. */
function trackedByGit(path: string): boolean {
  // Asked from the file's own folder, so a --env-path into another repository is checked against that one.
  return spawnSync('git', ['ls-files', '--error-unmatch', '--', basename(path)], { cwd: dirname(path), stdio: 'ignore' }).status === 0;
}

function envFactsOf(deps: AgentSetupDeps): EnvFacts {
  const path = deps.projectManager.getEnvPath(deps.options.envPath);
  const exists = existsSync(path);
  return exists
    ? { exists, variables: Object.keys(deps.fileManager.readEnvFile(deps.options.envPath)).length, ...(trackedByGit(path) ? { trackedInGit: true } : {}) }
    : { exists, variables: 0 };
}

/**
 * Run 18: encrypting a .env that Git already tracks leaves its old plaintext in Git history. The result says so, with
 * the next step: the values are exposed to anyone with the repository, so rotate them.
 */
const ENV_IN_GIT_HISTORY = {
  code: 'ENV_IN_GIT_HISTORY',
  message: 'This .env was committed to Git before Capy encrypted it, so its old values are still in the Git history. Anyone with a copy of the repository can read them.', // COPY-FLAG
  next: 'Rotate these secrets: change each one where it was issued, then save the new value with Capy (`capy rotate` handles the providers it knows).', // COPY-FLAG
} as const;

function withEnvHistoryWarning(outcome: AgentOutcome, env: EnvFacts): AgentOutcome {
  if (outcome.kind !== 'done' || env.trackedInGit !== true || typeof outcome.result.pushed !== 'number' || outcome.result.pushed === 0) return outcome;
  return { kind: 'done', result: { ...outcome.result, warnings: [ENV_IN_GIT_HISTORY] } };
}

/** The silent sign-in failures that a browser cannot fix (an unreachable service, a failing refresh). */
function isTransientAuthFailure(auth: AuthResult): boolean {
  return auth.error_code === 'network' || auth.error_code === 'server_error';
}

/**
 * Nobody to sign in: never a browser. `capy --remote` is the way to get a session (CAP-1035, CAP-1039), so the refusal says that
 * command is next.
 * A failure the browser could not fix anyway (offline, a failing service) keeps the existing sentence and names none.
 */
function notSignedIn(auth: AuthResult, devMode: boolean | undefined): Refusal {
  const reason = auth.error_code ?? 'no_session';
  if (isTransientAuthFailure(auth)) {
    return { code: ERROR_CODES.AUTH_FAILED, message: silentAuthFailureMessage(auth, devMode === true), exitCode: 1, extra: { reason } };
  }
  return {
    code: ERROR_CODES.AUTH_FAILED,
    message: `${auth.error || 'Not authenticated'}. ${signInRemedy(devMode === true)}`, // COPY-FLAG
    exitCode: 1,
    extra: { reason, next_command: `${signInCommand(devMode === true)} --json` },
  };
}

type SignedIn =
  | { readonly ok: true; readonly auth: AuthResult }
  | { readonly ok: false; readonly refusal: Refusal };

/** A session from what is stored, scoped to `orgId` when there is one; never a browser. */
async function signIn(deps: AgentSetupDeps, orgId: string | undefined): Promise<SignedIn> {
  const attempt = await settle(async () => {
    const scoped = await deps.authService.authenticateSilent(orgId);
    return scoped.success || orgId === undefined ? scoped : deps.authService.authenticateSilent();
  });
  if (!attempt.ok) return { ok: false, refusal: refusalFor(attempt.error) };
  if (!attempt.value.success) return { ok: false, refusal: notSignedIn(attempt.value, deps.devMode) };
  return { ok: true, auth: attempt.value };
}

/** The refusal when nothing stored signs anyone in (scoped to `orgId` when there is one); undefined when someone is signed in. */
export async function signedOutRefusal(deps: AgentSetupDeps, orgId: string | undefined): Promise<Refusal | undefined> {
  const signed = await signIn(deps, orgId);
  if (!signed.ok) return signed.refusal;
  if (!orgId) return undefined;
  if (signed.auth.organization_id !== orgId || !signed.auth.user_id) {
    return { code: ERROR_CODES.ORG_NOT_FOUND, exitCode: 1, message: 'Check the signed-in account and the organization for this folder.' };
  }
  if (hasUsableOrgKeys(orgId, signed.auth.user_id)) return undefined;
  const name = signed.auth.organizations?.find(org => org.id === orgId)?.name ?? orgId;
  return { code: ERROR_CODES.ORG_KEYS_MISSING, exitCode: 1,
    message: orgKeyMissingMessage(name, deps.devMode === true),
    extra: { next_command: orgKeyMissingNextCommand(deps.devMode === true) } };
}

/** A session scoped to the organization that was chosen. An organization the service does not know is ORG_NOT_FOUND. */
async function scopeToOrg(deps: AgentSetupDeps, org: OrgRef): Promise<SignedIn> {
  const attempt = await settle(() => deps.authService.authenticateSilent(org.id));
  if (!attempt.ok) return { ok: false, refusal: refusalFor(attempt.error) };
  if (attempt.value.success) return { ok: true, auth: attempt.value };
  if (attempt.value.error_code === 'org_not_found') {
    return { ok: false, refusal: { code: ERROR_CODES.ORG_NOT_FOUND, message: `No organization ${org.name} is available to this account. Run the same command without --org to choose one of yours.`, exitCode: 1, extra: { org } } }; // COPY-FLAG
  }
  return { ok: false, refusal: notSignedIn(attempt.value, deps.devMode) };
}

const orgRefsOf = (auth: AuthResult): readonly OrgRef[] => (auth.organizations ?? []).map((o) => ({ id: o.id, name: o.name }));

/** A refusal with the project (and organization) it happened to attached: the project exists, so it is never "nothing happened". */
function withProject(refusal: Refusal, org: OrgRef, project: ProjectRef): AgentOutcome {
  return refusalOutcome({ ...refusal, extra: { ...(refusal.extra ?? {}), project, org } });
}

/** Everything a run needs once the organization, the session and the project's identity are known. */
interface RunContext {
  readonly org: OrgRef;
  readonly auth: AuthResult;
  readonly userId: string;
  readonly env: EnvFacts;
  readonly dryRun: boolean;
  /** The folder is in a git repository, so keep.lock can be shared through Git. */
  readonly inGit: boolean;
  /** The folder is in Git and `--share-setup` was not typed: the human is asked before anything is written. */
  readonly askShare: boolean;
  /** `--share-setup yes`: keep.lock is committed so copies of the code share the setup. Otherwise keepless. */
  readonly share: boolean;
  /** CAP-936: the Set up step was answered, which is the yes to encrypting the .env: its confirm is not asked again. */
  readonly encryptConsented?: boolean;
  /**
   * Whether the local .env is rewritten encrypted. Only "Skip for now" on "Encrypt your
   * local secrets?" leaves it plain (with its header written); with no local scripts to ask about it is encrypted.
   */
  readonly encryptLocal?: boolean;
}

/** The first branch's name and protection, as every JSON result reports it. */
const branchJson = (name: string, isProtected: boolean) => ({ name, protected: isProtected });

/** The folder's keep.lock for a project, with no variables yet. */
const identityKeep = (project: ProjectInitResult): KeepFile => ({
  version: '3.0',
  org_id: project.org_id,
  project_id: project.project_id,
  project_name: project.project_name,
  variables: {},
});

type PushedEnv =
  | { readonly ok: true; readonly pushed: number; readonly encrypted?: boolean }
  | { readonly ok: false; readonly refusal: Refusal };

/**
 * Encrypts the folder's `.env` and pushes it to `branch`. Nothing to push is a push of 0. A value that is already
 * encrypted must decrypt with this project's key (the cross-org guard names the variables and refuses).
 */
async function pushFolderEnv(
  deps: AgentSetupDeps,
  ctx: RunContext,
  project: ProjectInitResult,
  keep: KeepFile,
  encryptionKey: string,
  branch: string,
): Promise<PushedEnv> {
  if (ctx.env.variables === 0) return { ok: true, pushed: 0 };
  const prepared = await settle(async () => deps.decryptLocalEnv(deps.fileManager.readEnvFile(deps.options.envPath), encryptionKey));
  if (!prepared.ok) return { ok: false, refusal: refusalFor(prepared.error) };
  const encrypt = ctx.encryptLocal !== false;
  const result = await deps.pushEnv(prepared.value, encryptionKey, branch, keep, project, ctx.auth, encrypt);
  if (!result.ok) return { ok: false, refusal: refusalFor(result.error) };

  return { ok: true, pushed: Object.keys(prepared.value).length, encrypted: encrypt };
}

// ---------------------------------------------------------------------------------------------------------------------
// A new project
// ---------------------------------------------------------------------------------------------------------------------

interface NewProject {
  readonly name: string;
  readonly branch: string;
  readonly isProtected: boolean;
}

/** The marker a setup leaves while it is unfinished: what a rerun has to agree with. */
const pendingOf = (project: ProjectInitResult, plan: NewProject): PendingSetup => ({
  org_id: project.org_id,
  project_id: project.project_id,
  branch: plan.branch,
  protected: plan.isProtected,
});

/** Creates the project, links the folder, creates the first branch and pushes the `.env`, in that order. */
async function createAndLink(deps: AgentSetupDeps, ctx: RunContext, plan: NewProject): Promise<AgentOutcome> {
  const created = await settle(() => deps.serviceClient.initializeProject(plan.name, ctx.org.id));
  if (!created.ok) return refusalOutcome(createRefusalFor(created.error));
  // Only once the name is taken by this project: a refused name leaves the folder (and .gitignore) as it was.
  deps.configureFolder(ctx.share);
  const project = created.value;
  const ref: ProjectRef = { id: project.project_id, name: project.project_name };

  // The link comes first: from here on the folder names the project, so a failed run is finished by running it again.
  const linked = await settle(async () => {
    deps.projectManager.writeSyncStateUserId(ctx.userId);
    deps.fileManager.writeKeepFile(identityKeep(project));
    deps.projectManager.writePendingSetup(pendingOf(project, plan));
  });
  if (!linked.ok) return withProject(refusalFor(linked.error), ctx.org, ref);

  return finishSetup(deps, ctx, project, plan, true);
}

/**
 * The steps after the folder is linked: the key, the first branch (made unless it is already there), the local branch
 * file, and the `.env`. The same steps finish a run that stopped half way (`agentResume`).
 */
async function finishSetup(
  deps: AgentSetupDeps,
  ctx: RunContext,
  project: ProjectInitResult,
  plan: NewProject,
  createBranch: boolean,
): Promise<AgentOutcome> {
  const ref: ProjectRef = { id: project.project_id, name: project.project_name };
  const key = await settle(() => resolveProjectKey(ctx.org.id, project.project_id, ctx.userId, deps.keyServiceOps));
  if (!key.ok) return withProject(refusalFor(key.error), ctx.org, ref);

  if (createBranch) {
    const made = await settle(() => deps.serviceClient.createBranch(project.project_id, plan.branch, plan.isProtected));
    if (!made.ok) {
      return withProject({
        code: ERROR_CODES.BRANCH_CREATE_FAILED,
        message: `Created project ${ref.name}, but not its first branch ${plan.branch}. Run the same command again: setup finishes this project.`, // COPY-FLAG
        exitCode: 1,
        extra: { branch: branchJson(plan.branch, plan.isProtected) },
      }, ctx.org, ref);
    }
  }

  const local = await settle(async () => {
    deps.projectManager.writeActiveBranch(plan.branch);
    deps.fileManager.ensureCapyGitignore();

  });
  if (!local.ok) return withProject(refusalFor(local.error), ctx.org, ref);

  const keep = deps.projectManager.readKeepFile() ?? identityKeep(project);
  const pushed = await pushFolderEnv(deps, ctx, project, keep, key.value, plan.branch);
  // A push rewrites the sync state: the marker is written again, so it outlives the push until the last step is done.
  const marked = await settle(async () => deps.projectManager.writePendingSetup(pendingOf(project, plan)));
  if (!pushed.ok) return withProject({ ...pushed.refusal, extra: { ...(pushed.refusal.extra ?? {}), branch: branchJson(plan.branch, plan.isProtected), pushed: 0 } }, ctx.org, ref);
  if (!marked.ok) return withProject(refusalFor(marked.error), ctx.org, ref);

  const closed = await settle(async () => {
    deps.installGitHooks();
    deps.projectManager.clearPendingSetup();
  });
  if (!closed.ok) return withProject(refusalFor(closed.error), ctx.org, ref);
  return {
    kind: 'done',
    result: {
      ok: true,
      created: true,
      org: ctx.org,
      project: ref,
      branch: branchJson(plan.branch, plan.isProtected),
      pushed: pushed.pushed,
      env_found: ctx.env.exists,
      // What this run wrote, as facts for the summary's Files Changed: keep.lock always, and the .env
      // rewritten encrypted when it had values to push (pushAndEncryptLocalEnv writes it after the push).
      keep_lock_written: true,
      env_encrypted: pushed.pushed > 0 && pushed.encrypted !== false,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// An existing project
// ---------------------------------------------------------------------------------------------------------------------

/** The keep.lock of a project with no secrets yet; the folder is linked and nothing is pulled. */
function linkEmptyProject(deps: AgentSetupDeps, ctx: RunContext, project: ProjectRef, branch: string, isProtected: boolean): AgentOutcome {
  deps.projectManager.writeSyncStateUserId(ctx.userId);
  deps.configureFolder(ctx.share);
  deps.fileManager.writeKeepFile({ version: '3.0', org_id: ctx.org.id, project_id: project.id, project_name: project.name, variables: {} });
  deps.projectManager.writeActiveBranch(branch);
  deps.fileManager.ensureCapyGitignore();
  deps.installGitHooks();
  return linkedResult(ctx, project, branch, isProtected, 0);
}

function linkedResult(ctx: RunContext, project: ProjectRef, branch: string, isProtected: boolean, pulled: number): AgentOutcome {
  return {
    kind: 'done',
    result: { ok: true, created: false, org: ctx.org, project, branch: branchJson(branch, isProtected), pushed: 0, pulled, env_found: ctx.env.exists },
  };
}

/** Pulls `branch` of an existing project into the folder, as the terminal does: keep.lock, the branch file and an encrypted `.env`. */
async function linkExisting(deps: AgentSetupDeps, ctx: RunContext, project: ProjectRef, branch: string, isProtected: boolean): Promise<AgentOutcome> {
  const key = await settle(() => resolveProjectKey(ctx.org.id, project.id, ctx.userId, deps.keyServiceOps));
  if (!key.ok) return refusalOutcome(refusalFor(key.error));
  const fetched = await settle(() => deps.serviceClient.getDecryptData(project.id, branch, undefined, true));
  if (!fetched.ok) return pullFailed(deps, ctx, project, branch, isProtected, fetched.error);
  if (!fetched.value.keep_file) return outcomeOf(() => linkEmptyProject(deps, ctx, project, branch, isProtected));

  const data = fetched.value;
  const written = await settle(async () => {
    const serverKeep: KeepFile = { ...(JSON.parse(data.keep_file as string) as KeepFile), org_id: ctx.org.id, project_id: project.id, project_name: project.name };
    const plaintext = decryptedVariables(deps, data.env_content, key.value);
    // The folder's own plaintext variables are about to be replaced by the project's: keep a copy of them first.
    if (ctx.env.variables > 0) deps.fileManager.backupPlaintextEnv(deps.options.envPath, (line) => console.error(line));
    deps.projectManager.writeSyncStateUserId(ctx.userId);
    deps.configureFolder(ctx.share);
    deps.fileManager.writeKeepFile(serverKeep);
    deps.projectManager.writeActiveBranch(branch);
    deps.fileManager.ensureCapyGitignore();
    deps.fileManager.writeEncryptedEnvFile(plaintext, key.value, deps.options.envPath, serverKeep, branch);
    deps.fileManager.writeSyncState({
      last_sync: new Date().toISOString(),
      synced_variables: Object.keys(plaintext),
      user_id: ctx.userId,
      keep_hash: setSyncKeepHash(null, branch, SyncEngine.computeKeepHash(serverKeep, branch)),
    });

    deps.installGitHooks();
    return Object.keys(plaintext).length;
  });
  return written.ok ? linkedResult(ctx, project, branch, isProtected, written.value) : refusalOutcome(refusalFor(written.error));
}

/** The variables the person may read, decrypted. One they lack permission for is skipped, as the terminal skips it. */
function decryptedVariables(deps: AgentSetupDeps, envContent: string | undefined, key: string): Record<string, string> {
  const encrypted = envContent ? deps.fileManager.parseEnvContent(envContent) : {};
  return Object.fromEntries(
    Object.entries(encrypted).flatMap(([name, value]) => {
      const plain = settleSync(() => deps.fileManager.decryptValue(value, key));
      return plain === undefined ? [] : [[name, plain] as const];
    }),
  );
}

/** `fn`'s value, or undefined when it throws. */
function settleSync<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** Runs `step`; what it throws is a refusal, not an exception. */
async function outcomeOf(step: () => AgentOutcome): Promise<AgentOutcome> {
  const done = await settle(async () => step());
  return done.ok ? done.value : refusalOutcome(refusalFor(done.error));
}

/** A project with no secrets answers a pull with a coded 404 (NO_SECRETS): the folder is linked and nothing is pulled. Anything else is a refusal. */
async function pullFailed(deps: AgentSetupDeps, ctx: RunContext, project: ProjectRef, branch: string, isProtected: boolean, error: unknown): Promise<AgentOutcome> {
  const empty = error instanceof CapyError && error.details?.status === 404 && error.code === ERROR_CODES.NO_SECRETS;
  if (empty) return outcomeOf(() => linkEmptyProject(deps, ctx, project, branch, isProtected));
  return refusalOutcome({ ...refusalFor(error), extra: { project, org: ctx.org } });
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading state, then asking or acting
// ---------------------------------------------------------------------------------------------------------------------

function dryRunOutcome(ctx: RunContext, project: object, branch: object, pushes: number): AgentOutcome {
  return { kind: 'done', result: { ok: true, dry_run: true, org: ctx.org, project, branch, would_push: pushes, env_found: ctx.env.exists } };
}

/** Everything is answered: validate it against the service once more, then act. */
async function act(deps: AgentSetupDeps, setup: SetupOptions, ctx: RunContext, projects: readonly ProjectRef[], kind: 'new' | 'existing'): Promise<AgentOutcome> {
  // CAP-936: "Create project from folder" and "Create a new Capy project" are a new project: the project
  // question is not asked (a typed existing --project was refused by the Set up step).
  if (kind === 'new') return actNew(deps, setup, ctx, projects, undefined);
  const choice = chooseProject(projects, setup);
  if (choice.kind === 'unknown' || choice.kind === 'ambiguous') return problemOutcome(projectChoiceProblem(choice, ctx.org));
  if (choice.kind === 'existing') return actExisting(deps, setup, ctx, choice.project);
  // "Use existing Capy project" links an existing project, so only those are offered.
  return needsInput(setupForm({
    org: ctx.org,
    projects,
    existingOnly: true,
    answers: setup,
    variables: ctx.env.variables,
    envPath: deps.options.envPath,
    dryRun: ctx.dryRun,
    devMode: deps.devMode,
    askShare: ctx.askShare,
    folder: process.cwd(),
    inGit: ctx.inGit,
  }));
}

/**
 * An existing project: the branch is one of the project's own, and the human names it. No name is assumed, even when
 * the project has one branch: a project's first branch can have any name, and pulling or pushing a name the project
 * does not have splits its secrets across a branch nobody created. With no `--branch` the form asks; a `--branch` the
 * project does not have is BRANCH_NOT_FOUND. A project with no branch at all gets its first one the way the terminal
 * makes it (spec 3l, CAP-909): the form asks the terminal's first-branch question, and the rerun's `--branch` creates
 * that branch, open to the project, then links the folder to it.
 */
async function actExisting(deps: AgentSetupDeps, setup: SetupOptions, ctx: RunContext, project: ProjectRef): Promise<AgentOutcome> {
  const listed = await settle(() => deps.serviceClient.listBranches(project.id));
  if (!listed.ok) return refusalOutcome({ ...refusalFor(listed.error), extra: { project, org: ctx.org } });
  const names = listed.value.map((b) => b.name);
  if (names.length === 0) return firstBranchOfExisting(deps, setup, ctx, project);
  if (setup.branch === undefined) {
    return needsInput(setupForm({
      org: ctx.org,
      existingProject: project,
      branchChoices: listed.value.map((b) => ({ name: b.name, isProtected: b.is_protected === true })),
      answers: setup,
      variables: ctx.env.variables,
      envPath: deps.options.envPath,
      dryRun: ctx.dryRun,
      devMode: deps.devMode,
      askShare: ctx.askShare,
      folder: process.cwd(),
      inGit: ctx.inGit,
    }));
  }
  if (!names.includes(setup.branch)) {
    return refusalOutcome({
      code: ERROR_CODES.BRANCH_NOT_FOUND,
      message: `${project.name} has no branch ${setup.branch} (branches: ${names.join(', ')}).`, // COPY-FLAG
      exitCode: 1,
      extra: { project, org: ctx.org, branches: names },
    });
  }
  if (ctx.askShare) return askShare(deps, setup, ctx, { existingProject: project });
  // The branch's own protection, as the form's options showed it.
  const isProtected = listed.value.find((b) => b.name === setup.branch)?.is_protected === true;
  if (ctx.dryRun) return dryRunOutcome(ctx, project, branchJson(setup.branch, isProtected), 0);
  return linkExisting(deps, ctx, project, setup.branch, isProtected);
}

/**
 * An existing project with no branch yet: its setup stopped after the project was made and before its first branch.
 * No `--branch` (or answers given for a new project): the form asks for the first branch, as the terminal does. With one: the branch is created open to the
 * project (protection is a later, separate action, as in the terminal) and the folder is linked to it. Only a project
 * admin can create a branch; anyone else gets FIRST_BRANCH_NEEDS_ADMIN.
 */
async function firstBranchOfExisting(deps: AgentSetupDeps, setup: SetupOptions, ctx: RunContext, project: ProjectRef): Promise<AgentOutcome> {
  // A `--name` or `--protected` alongside means the answers were given for a new project, so the human has not seen this
  // project's own first-branch question: ask it, and create nothing (CAP-909 review). Those answers are not carried over.
  const answeredForNewProject = setup.name !== undefined || setup.protectedAnswer !== undefined;
  if (setup.branch === undefined || answeredForNewProject) {
    return needsInput(setupForm({
      org: ctx.org,
      existingProject: project,
      gaps: { name: false, branch: true, isProtected: false },
      answers: answeredForNewProject ? { ...setup, name: undefined, protectedAnswer: undefined, branch: undefined } : setup,
      variables: ctx.env.variables,
      envPath: deps.options.envPath,
      dryRun: ctx.dryRun,
      devMode: deps.devMode,
      askShare: ctx.askShare,
      folder: process.cwd(),
      inGit: ctx.inGit,
    }));
  }
  const branch = setup.branch;
  if (ctx.askShare) return askShare(deps, setup, ctx, { existingProject: project });
  if (ctx.dryRun) return dryRunOutcome(ctx, project, branchJson(branch, false), 0);
  const made = await settle(() => deps.serviceClient.createBranch(project.id, branch, false));
  if (!made.ok) {
    const err = made.error;
    // A 403 with no code of its own is "not a project admin"; one that carries a code is that refusal.
    if (err instanceof CapyError && err.code === ERROR_CODES.PERMISSION_DENIED && err.details?.code === undefined) {
      return refusalOutcome({
        code: ERROR_CODES.FIRST_BRANCH_NEEDS_ADMIN,
        message: `${project.name} has no branches yet, and only a project admin can create one. Ask a project admin to run \`capy\` in a folder for this project and create its first branch.`, // COPY-FLAG: the terminal's own wording
        exitCode: 1,
        extra: { project, org: ctx.org },
      });
    }
    return refusalOutcome({ ...refusalFor(err), extra: { project, org: ctx.org, branch: branchJson(branch, false) } });
  }
  return linkExisting(deps, ctx, project, branch, false);
}

/** The organization's projects in the shape `existingProjectNamed` reads. */
const listedIn = (org: OrgRef, projects: readonly ProjectRef[]) => projects.map((p) => ({ ...p, organization_id: org.id }));

/** A new project: ask for what is missing, else check the name is free and create it. */
async function actNew(
  deps: AgentSetupDeps,
  setup: SetupOptions,
  ctx: RunContext,
  projects: readonly ProjectRef[],
  asked: readonly ProjectRef[] | undefined,
): Promise<AgentOutcome> {
  const gaps = newProjectGaps(setup);
  if (asked !== undefined || hasGaps(gaps)) {
    const isTaken = (candidate: string) => existingProjectNamed(listedIn(ctx.org, projects), ctx.org.id, candidate) !== undefined;
    return needsInput(setupForm({
      org: ctx.org,
      projects: asked,
      gaps,
      answers: setup,
      variables: ctx.env.variables,
      suggestedName: suggestedName(isTaken),
      envPath: deps.options.envPath,
      dryRun: ctx.dryRun,
      devMode: deps.devMode,
      askShare: ctx.askShare,
      folder: process.cwd(),
      inGit: ctx.inGit,
    }));
  }
  const name = setup.name as string;
  const taken = existingProjectNamed(listedIn(ctx.org, projects), ctx.org.id, name);
  if (taken !== undefined) return nameAgain(deps, setup, ctx, projects, name, taken);
  const plan: NewProject = { name, branch: setup.branch as string, isProtected: setup.protectedAnswer === PROTECTED_YES };
  // The terminal's last question before anything is created: encrypt the .env and push it, or create nothing.
  const askEncrypt = ctx.env.variables > 0 && setup.encryptAnswer === undefined && ctx.encryptConsented !== true
    ? { variables: ctx.env.variables, project: name, org: ctx.org.name, branch: plan.branch }
    : undefined;
  if (ctx.askShare || askEncrypt !== undefined) return askShare(deps, setup, ctx, {}, askEncrypt);
  if (ctx.env.variables > 0 && setup.encryptAnswer === SHARE_NO) return skippedOutcome(ctx);
  if (ctx.dryRun) return dryRunOutcome(ctx, { name }, branchJson(plan.branch, plan.isProtected), ctx.env.variables);
  const outcome = await createAndLink(deps, ctx, plan);
  // The service refused the name though the list didn't have it (a deleted project's name, or a race): ask it again too.
  if (outcome.kind === 'refusal' && outcome.refusal.code === ERROR_CODES.PROJECT_NAME_EXISTS) return nameAgain(deps, setup, ctx, projects, name);
  return outcome;
}

/**
 * A taken project name is asked again, never a dead end (run 20): the same setup form asking only the name, with a
 * free default, under PROJECT_NAME_EXISTS and exit 3. Nothing has been created.
 */
function nameAgain(
  deps: AgentSetupDeps, setup: SetupOptions, ctx: RunContext, projects: readonly ProjectRef[], name: string, existing?: { readonly id: string; readonly name: string },
): AgentOutcome {
  const wanted = name.trim().toLowerCase();
  const isTaken = (candidate: string) => candidate.trim().toLowerCase() === wanted || existingProjectNamed(listedIn(ctx.org, projects), ctx.org.id, candidate) !== undefined;
  const again: SetupOptions = { ...setup, name: undefined };
  const form = setupForm({
    org: ctx.org, gaps: { ...newProjectGaps(again), name: true }, answers: again, variables: ctx.env.variables,
    suggestedName: suggestedName(isTaken), envPath: deps.options.envPath, dryRun: ctx.dryRun, devMode: deps.devMode,
    // Only the name: sharing, if still to ask, comes on the next run, as it would have.
    askShare: false, folder: process.cwd(), inGit: ctx.inGit,
  });
  const why = `${name} is taken in this organization. Choose another name.`; // COPY-FLAG
  return refusalOutcome({
    code: ERROR_CODES.PROJECT_NAME_EXISTS,
    message: `${why} Ask the human for another name, then run \`answer.rerun\`.`, // COPY-FLAG
    exitCode: EXIT_NEEDS_INPUT,
    extra: { ...(existing ? { project: existing } : {}), org: ctx.org, elicitation: { ...form, display: `${why}\n\n${form.display}` } },
  });
}

/** Everything else is answered, and only "this folder only, or shared through Git" is left: the form asks it alone. */
function askShare(
  deps: AgentSetupDeps,
  setup: SetupOptions,
  ctx: RunContext,
  at: { readonly existingProject?: ProjectRef },
  askEncrypt?: EncryptQuestion,
): AgentOutcome {
  return needsInput(setupForm({
    org: ctx.org,
    ...at,
    answers: setup,
    variables: ctx.env.variables,
    envPath: deps.options.envPath,
    dryRun: ctx.dryRun,
    devMode: deps.devMode,
    askShare: ctx.askShare,
    ...(askEncrypt === undefined ? {} : { askEncrypt }),
    folder: process.cwd(),
    inGit: ctx.inGit,
  }));
}

/** The human said No to encrypting the `.env`: as in the terminal, nothing is created and the `.env` is left as it is. */
function skippedOutcome(ctx: RunContext): AgentOutcome {
  return {
    kind: 'done',
    result: {
      ok: true,
      created: false,
      skipped: true,
      message: 'Skipped. Nothing was created and your .env was not modified.', // COPY-FLAG: the terminal's wording
      org: ctx.org,
      env_found: ctx.env.exists,
    },
  };
}

/** What a shared setup hands the agent: the `git` action, and whether the .gitignore had to stay out of it. */
export interface PreparedSharedSetup extends InitialKeepCommit {
  readonly git: AgentGitAction;
}

/**
 * A finished setup that shares keep.lock through Git ends with a `git` action: the agent commits the files and opens the
 * pull request with its own Git and GitHub access (CAP-954, Vincent 2026-11-29). Capy commits nothing in agent mode, and
 * a dry run readies nothing. Every finished setup says whether it shares (`shared_through_git`).
 */
function committed(deps: AgentSetupDeps, outcome: AgentOutcome, share: boolean, dryRun: boolean, prAnswer?: string): AgentOutcome {
  if (outcome.kind !== 'done') return outcome;
  const withSharing: AgentOutcome = { kind: 'done', result: { ...outcome.result, shared_through_git: share } };
  if (!share || dryRun) return withSharing;
  try {
    const prepared = deps.prepareSharedSetup(prAnswer);
    const prior = (withSharing.result.warnings as readonly unknown[] | undefined) ?? [];
    // CAP-948: the .gitignore had changes Capy did not make, so it stays out of the commit: say so, with the next step.
    const warnings = [...prior, ...(prepared.gitignore === 'left' ? [GITIGNORE_NOT_COMMITTED] : [])];
    return { kind: 'done', result: { ...withSharing.result, git: prepared.git, ...(warnings.length === 0 ? {} : { warnings }) } };
  } catch (error) {
    return refusalOutcome({ ...refusalFor(error), extra: { org: outcome.result.org, project: outcome.result.project, branch: outcome.result.branch } });
  }
}

/** The one refusal that hands every unanswered question to the agent. Exit 3. */
function needsInput(form: ElicitationForm): AgentOutcome {
  return refusalOutcome({
    code: ERROR_CODES.INIT_INPUT_REQUIRED,
    message: '`capy` needs answers to set up this folder. Pass them as flags, or run it in a terminal.', // COPY-FLAG
    exitCode: EXIT_NEEDS_INPUT,
    extra: { elicitation: form },
  });
}

/** Whether keep.lock is shared through Git, and whether that is still to be asked. Outside Git it is never shared. */
interface Sharing {
  readonly inGit: boolean;
  readonly askShare: boolean;
  readonly share: boolean;
}

function sharingOf(setup: SetupOptions): Sharing {
  if (!isGitRepo(process.cwd())) return { inGit: false, askShare: false, share: false };
  return { inGit: true, askShare: setup.shareAnswer === undefined, share: setup.shareAnswer === SHARE_YES };
}

/** The organization is decided and the session is scoped to it: the key, the projects, then ask or act. */
async function withOrg(deps: AgentSetupDeps, setup: SetupOptions, env: EnvFacts, org: OrgRef, sharing: Sharing): Promise<AgentOutcome> {
  const scoped = await scopeToOrg(deps, org);
  if (!scoped.ok) return refusalOutcome(scoped.refusal);
  const userId = scoped.auth.user_id;
  if (userId === undefined) return refusalOutcome(notSignedIn({ success: false, error: 'No user', error_code: 'no_session' }, deps.devMode));
  // A teammate invited to this organization has no key on this device until they redeem the invite.
  if (!hasOrgKey(org.id, userId)) {
    return refusalOutcome({ code: ERROR_CODES.ORG_KEYS_MISSING, message: orgKeyMissingMessage(org.name, deps.devMode === true), exitCode: 1, extra: { org, next_command: orgKeyMissingNextCommand(deps.devMode === true) } });
  }

  const listed = await settle(() => deps.serviceClient.listProjects());
  // "The lookup failed" is not "this organization has none": it must never end in creating a project.
  if (!listed.ok) {
    const cause = listed.error instanceof CapyError ? listed.error.code : ERROR_CODES.SERVICE_ERROR;
    return refusalOutcome({
      code: ERROR_CODES.PROJECT_LOOKUP_FAILED,
      message: 'Could not read the projects of this organization, so nothing was created. Check the connection and run the same command again.', // COPY-FLAG
      exitCode: 1,
      extra: { org, cause },
    });
  }
  const projects: readonly ProjectRef[] = excludeSystemProject(listed.value.filter((p) => p.organization_id === org.id)).map((p) => ({ id: p.id, name: p.name }));
  const dryRun = deps.options.dryRun === true;
  const ctx: RunContext = { org, auth: scoped.auth, userId, env, dryRun, ...sharing };
  const gated = setUpStep(deps, setup, ctx, projects);
  if (gated.kind === 'stop') return gated.outcome;
  const acted = await act(deps, gated.setup, { ...ctx, encryptConsented: true, encryptLocal: encryptsLocal(gated.setup) }, projects, gated.choice === 'import' ? 'existing' : 'new');
  const outcome = dryRun ? acted : withScripts(acted, gated.setup, binName(deps.devMode === true));
  return withEnvHistoryWarning(withSetUp(committed(deps, outcome, sharing.share, dryRun, setup.prAnswer), gated.choice, gated.setup), env);
}

/**
 * CAP-977: when only one choice fits, the Set up form does not ask it, so answering the step is choosing it. Chat
 * agents get it as `--choice <fixed>` in the rerun, but a Keep conversation only sends the form's fields back: without
 * this, the step's answers come back with no choice and the same form is asked again, forever. Only a step that was
 * answered (a scope answer is given) takes the choice; with several choices that fit, none is ever picked.
 */
function withAnsweredFixedChoice(setup: SetupOptions, variables: number, projectCount: number): SetupOptions {
  if (setup.choice !== undefined) return setup;
  const answered = setup.discoverAnswer !== undefined || setup.deploymentsAnswer !== undefined || setup.runScriptsAnswer !== undefined;
  if (!answered || offeredChoices(variables, projectCount).length > 0) return setup;
  return { ...setup, choice: fittingChoices(variables, projectCount)[0] };
}

type SetUpGate =
  | { readonly kind: 'stop'; readonly outcome: AgentOutcome }
  | { readonly kind: 'go'; readonly choice: SetupChoice; readonly setup: SetupOptions };

/**
 * CAP-936, the Set up step (spec 3k §2 and §3, user flow Step 6 turn 1). No `--choice`: the form asks it alone, with
 * only the choices that fit. A typed one that doesn't fit is refused with the choices that do. Skip creates nothing.
 * Existing and new are a new project, and answering the step is the yes to encrypting the .env (no second confirm).
 * Import links an existing project, so only existing projects are offered after it.
 */
function setUpStep(deps: AgentSetupDeps, given: SetupOptions, ctx: RunContext, projects: readonly ProjectRef[]): SetUpGate {
  if (given.manageAnswer === YES) return managedSetUp(deps, given, ctx, projects);
  const variables = ctx.env.variables;
  const setup = withAnsweredFixedChoice(given, variables, projects.length);
  if (setup.choice === undefined) {
    const offered = offeredChoices(variables, projects.length);
    const fixed = offered.length === 0 ? fittingChoices(variables, projects.length)[0] : undefined;
    // CAP-941: when a choice creates a project, its name and first branch are asked here too (one round trip).
    const createsProject = [...offered, ...(fixed === undefined ? [] : [fixed])].some((c) => c === 'existing' || c === 'new');
    const gaps = newProjectGaps(setup);
    const isTaken = (candidate: string) => existingProjectNamed(listedIn(ctx.org, projects), ctx.org.id, candidate) !== undefined;
    const newProject = createsProject && hasGaps(gaps) ? { gaps, suggestedName: suggestedName(isTaken) } : undefined;
    return {
      kind: 'stop',
      outcome: needsInput(setupForm({
        org: ctx.org,
        setUp: { offered, ...(fixed === undefined ? {} : { fixed }), ...(newProject === undefined ? {} : { newProject }), ...scriptsQuestion() },
        askShare: ctx.askShare,
        answers: setup,
        variables,
        envPath: deps.options.envPath,
        dryRun: ctx.dryRun,
        devMode: deps.devMode,
        folder: process.cwd(),
        inGit: ctx.inGit,
        ...(ctx.env.trackedInGit === true ? { envInGit: true } : {}),
      })),
    };
  }
  const choice = setup.choice as SetupChoice;
  const misfit = choiceFitProblem(choice, variables, projects.length, setup.project, NEW_PROJECT);
  if (misfit !== null) return { kind: 'stop', outcome: problemOutcome(misfit) };
  if (choice === 'skip') return { kind: 'stop', outcome: notNowOutcome(ctx) };
  // CAP-941: the one form's name and first branch belong to the new-project choices. With "Use existing Capy project"
  // the name is never used, and a branch is only one of the linked project's own once that project is answered: until
  // then a typed branch (the form's default) is dropped, so the project's branch is always asked, never picked for the
  // human. Once the project is answered the branch answer stands, so a conversation re-applying its answers moves on.
  if (choice === 'import' && (setup.name !== undefined || (setup.project === undefined && setup.branch !== undefined))) {
    return { kind: 'go', choice, setup: { ...setup, name: undefined, ...(setup.project === undefined ? { branch: undefined } : {}) } };
  }
  // A typed --encrypt-env no still means what it means in the terminal: nothing is created.
  if (choice !== 'import' && variables > 0 && setup.encryptAnswer === SHARE_NO) return { kind: 'stop', outcome: skippedOutcome(ctx) };
  // Existing and new: a new project, and the step's yes is the yes to encrypting (`encryptConsented`).
  return { kind: 'go', choice, setup };
}

/** "Skip for now" on "Encrypt your local secrets?" (the run_scripts field's `no`). */
const RUN_SCRIPTS_SKIP = 'no';

/**
 * The .env is encrypted, except when Keep's "Encrypt your local secrets?" was answered "Skip for now". Outside Keep
 * the same field only asks about the scripts, so `--no-run-scripts` alone never leaves the .env in plain text.
 */
function encryptsLocal(setup: SetupOptions): boolean {
  return !(setup.manageAnswer === YES && setup.runScriptsAnswer === RUN_SCRIPTS_SKIP && (scriptsQuestion().scripts ?? []).length > 0);
}

/**
 * Discover's "Setup Capy in Folder" in a Keep conversation. The project is always made
 * from this folder (existing secrets or none), keep.lock is written and the encrypted secrets are sent; services and
 * deployments are what Discover showed. Set up asks only name, branch, sharing and the local scripts, one at a time.
 */
function managedSetUp(deps: AgentSetupDeps, given: SetupOptions, ctx: RunContext, projects: readonly ProjectRef[]): SetUpGate {
  const choice = fittingChoices(ctx.env.variables, 0)[0]!;
  const setup: SetupOptions = { ...given, choice, discoverAnswer: YES, deploymentsAnswer: YES };
  const scripts = scriptsQuestion().scripts ?? [];
  const gaps = newProjectGaps(setup);
  const open = hasGaps(gaps) || ctx.askShare || (scripts.length > 0 && setup.runScriptsAnswer === undefined);
  if (!open) return { kind: 'go', choice, setup };
  const isTaken = (candidate: string) => existingProjectNamed(listedIn(ctx.org, projects), ctx.org.id, candidate) !== undefined;
  return {
    kind: 'stop',
    outcome: needsInput(setupForm({
      org: ctx.org,
      setUp: { offered: [], fixed: choice, managed: true, newProject: { gaps, suggestedName: suggestedName(isTaken) }, ...(scripts.length > 0 ? { scripts } : {}) },
      askShare: ctx.askShare,
      answers: setup,
      variables: ctx.env.variables,
      envPath: deps.options.envPath,
      dryRun: ctx.dryRun,
      devMode: deps.devMode,
      folder: process.cwd(),
      inGit: ctx.inGit,
    })),
  };
}

/** Skip, or "Not now": nothing is created and the .env is left as it is. Signed in, with this machine's keys. */
function notNowOutcome(ctx: RunContext): AgentOutcome {
  return {
    kind: 'done',
    result: { ok: true, created: false, skipped: true, setup_choice: 'skip', message: NOT_NOW_MESSAGE, org: ctx.org, env_found: ctx.env.exists },
  };
}

/** CAP-960: the Set up step asks about package.json's scripts only when some can be wrapped with `capy run`. */
function scriptsQuestion(): { readonly scripts?: readonly string[] } {
  const wrap = folderScriptPlan(process.cwd())?.wrap ?? [];
  return wrap.length === 0 ? {} : { scripts: wrap };
}

/**
 * CAP-960: once the project is set up, the local scripts in package.json start with `capy run` (unless the human said
 * no), and the result says how to run the app (`run`) and what changed (`scripts`). Capy writes package.json in agent
 * mode too; a shared setup lists it in `git.files`, so the agent commits it with keep.lock.
 */
function withScripts(outcome: AgentOutcome, setup: SetupOptions, bin: string): AgentOutcome {
  if (outcome.kind !== 'done' || outcome.result.created === false && outcome.result.skipped === true) return outcome;
  const wired = wiredOrFailure(setup, bin);
  const scripts = wired.ok ? wired.scripts : undefined;
  const notWired = wired.ok ? undefined : wired.failure;
  // A .env "Skip for now" left in plain text runs as it always did, so the run line says so.
  const run = outcome.result.env_encrypted === false && outcome.result.pushed !== 0 ? { command: null, message: SETUP_COPY.run.plain } : runReport(scripts, bin);
  return { kind: 'done', result: { ...outcome.result, ...(scripts === undefined ? {} : { scripts }), ...(notWired === undefined ? {} : { scripts_not_wired: notWired }), run } };
}

/** package.json's scripts wired (or left) as answered; a package.json that can't be read or written is not a failed setup. */
function wiredOrFailure(setup: SetupOptions, bin: string): { readonly ok: true; readonly scripts?: WiredScripts } | { readonly ok: false; readonly failure?: StepFailure } {
  try {
    return { ok: true, scripts: wireScripts(process.cwd(), bin, setup.runScriptsAnswer === YES) };
  } catch (err) {
    // CAP-980: when the person said yes to wrapping the scripts, the result says it did not happen.
    return setup.runScriptsAnswer === YES
      ? { ok: false, failure: stepFailure(err instanceof CapyError ? err.code : ERROR_CODES.PERMISSION_DENIED, STEP_FAILURE_COPY.scriptsNotWired, bin, `${bin} setup --run-scripts yes --json`) }
      : { ok: false };
  }
}

/** Every result of a run that answered the Set up step says what was chosen and what is in scope. */
function withSetUp(outcome: AgentOutcome, choice: SetupChoice, setup: SetupOptions): AgentOutcome {
  if (outcome.kind !== 'done') return outcome;
  const scope = typedSetUp(setup);
  return {
    kind: 'done',
    result: { ...outcome.result, setup_choice: choice, scope: { encrypt: encryptsLocal(setup), discover: scope?.discover ?? true, deployments: scope?.deployments ?? true, run_scripts: scope?.runScripts ?? false } },
  };
}

/**
 * Sets up a folder that is not a project yet. Never prompts, never opens a browser, never throws: a failure is a
 * refusal with a code.
 */
export async function agentSetup(deps: AgentSetupDeps, setup: SetupOptions): Promise<AgentOutcome> {
  const problem = answerProblem(setup);
  if (problem !== null) return problemOutcome(problem);

  const env = await settle(async () => envFactsOf(deps));
  if (!env.ok) return refusalOutcome(refusalFor(env.error));

  // "Which folder contains your project?" comes first, as in the terminal, and alone: the answer decides the rest.
  if (setup.folder === undefined) {
    const subfolders = await settle(async () => projectSubfolders(process.cwd()));
    return needsInput(setupForm({
      folderChoices: { here: process.cwd(), subfolders: subfolders.ok ? subfolders.value : [] },
      answers: setup,
      variables: env.value.variables,
      envPath: deps.options.envPath,
      dryRun: deps.options.dryRun === true,
      devMode: deps.devMode,
    }));
  }
  const sharing = sharingOf(setup);

  const signed = await signIn(deps, deps.projectManager.readSyncState()?.org_id);
  if (!signed.ok) return refusalOutcome(signed.refusal);

  const orgs = orgRefsOf(signed.auth);
  const choice = chooseOrg(orgs, setup.org);
  if (choice.kind === 'none' || choice.kind === 'unknown' || choice.kind === 'ambiguous') return problemOutcome(orgChoiceProblem(choice, orgs));
  if (choice.kind === 'ask') {
    // The projects to choose from are the organization's, so the organization is asked first and the rest on the next run.
    return needsInput(setupForm({
      orgChoices: choice.orgs,
      answers: setup,
      variables: env.value.variables,
      envPath: deps.options.envPath,
      dryRun: deps.options.dryRun === true,
      devMode: deps.devMode,
      askShare: sharing.askShare,
      folder: process.cwd(),
      inGit: sharing.inGit,
    }));
  }
  return withOrg(deps, setup, env.value, choice.org, sharing);
}

// ---------------------------------------------------------------------------------------------------------------------
// A run that stopped half way
// ---------------------------------------------------------------------------------------------------------------------

/**
 * What a linked folder's run does with the setup flags: end with a result or a refusal, or go on to the sync a linked
 * folder always gets. `ignoredFlags` are the setup flags that were typed and applied to nothing (a healthy project is
 * not set up again), so the sync's answer can say so.
 */
export type LinkedStep = AgentOutcome | { readonly kind: 'sync'; readonly ignoredFlags: readonly string[] };

const syncStep = (ignoredFlags: readonly string[]): LinkedStep => ({ kind: 'sync', ignoredFlags });

/** The refusal for answers that differ from the setup the folder is in the middle of. Names the flags, never a value. */
function pendingMismatch(pending: PendingSetup, projectName: string, flags: readonly string[]): AgentOutcome {
  return refusalOutcome({
    code: ERROR_CODES.SETUP_PENDING_MISMATCH,
    message: 'An earlier setup of this folder did not finish, and these answers differ from it. Run the same command again with its answers.', // COPY-FLAG
    exitCode: 1,
    extra: {
      org: { id: pending.org_id },
      project: { id: pending.project_id, name: projectName },
      branch: branchJson(pending.branch, pending.protected),
      differs: flags,
    },
  });
}

/**
 * The same command, run again in a folder that is already linked, after a run that stopped after the project was
 * created. It resumes only when the folder carries the pending-setup marker for the project keep.lock names, and
 * `--name` and `--branch` are given and agree with it (a typed `--protected` must agree too). It then finishes the missing steps: the
 * first branch, the local branch file, the `.env` push.
 *
 * With the marker, and a typed flag that differs from it: a refusal (SETUP_PENDING_MISMATCH), nothing changed.
 * In every other case the folder is a healthy project (or the flags are not that rerun): bare `capy` syncs the
 * folder as it always has, and the setup flags that were typed are reported as ignored.
 */
export async function agentResume(deps: AgentSetupDeps, setup: SetupOptions, state: ProjectState): Promise<LinkedStep> {
  const { projectId, organizationId, projectName } = state;
  const typed = givenSetupFlags(setup);
  const pending = pendingSetupOf(deps.projectManager.readSyncState());
  const marked = pending !== undefined && state.hasKeepFile && pending.project_id === projectId && pending.org_id === organizationId;
  if (!marked || projectName === undefined) return syncStep(typed);

  const differs = pendingDisagreements(setup, pending, { projectId: pending.project_id, projectName });
  if (differs.length > 0) return pendingMismatch(pending, projectName, differs);
  // A typed --org is checked whatever else was typed: another organization is a refusal, never a sync.
  const orgDiffers = await orgMismatch(deps, setup, pending, projectName);
  if (orgDiffers !== undefined) return orgDiffers;
  // Protection is not asked in setup, so the rerun of a stopped setup is complete with its name and branch.
  const complete = setup.name === projectName && setup.branch !== undefined;
  if (!complete) return syncStep(typed);

  const problem = answerProblem(setup);
  if (problem !== null) return problemOutcome(problem);
  return resumeSetup(deps, setup, pending, projectName);
}

/** Whether `--org`, when typed, names the organization of the pending setup. Not typed: it agrees. */
function orgAgrees(typed: string | undefined, orgs: readonly OrgRef[], pending: PendingSetup): boolean {
  if (typed === undefined) return true;
  const choice = chooseOrg(orgs, typed);
  return choice.kind === 'picked' && choice.org.id === pending.org_id;
}

/** With `--org` typed: the refusal when it does not name the pending setup's organization (the session resolves it). Nothing is written. */
async function orgMismatch(deps: AgentSetupDeps, setup: SetupOptions, pending: PendingSetup, projectName: string): Promise<AgentOutcome | undefined> {
  if (setup.org === undefined) return undefined;
  const signed = await signIn(deps, pending.org_id);
  if (!signed.ok) return refusalOutcome(signed.refusal);
  return orgAgrees(setup.org, orgRefsOf(signed.auth), pending) ? undefined : pendingMismatch(pending, projectName, ['--org']);
}

async function resumeSetup(deps: AgentSetupDeps, setup: SetupOptions, pending: PendingSetup, projectName: string): Promise<LinkedStep> {
  const env = await settle(async () => envFactsOf(deps));
  if (!env.ok) return refusalOutcome(refusalFor(env.error));
  const signed = await signIn(deps, pending.org_id);
  if (!signed.ok) return refusalOutcome(signed.refusal);
  const orgs = orgRefsOf(signed.auth);
  const org = orgs.find((o) => o.id === pending.org_id) ?? { id: pending.org_id, name: pending.org_id };
  const scoped = await scopeToOrg(deps, org);
  if (!scoped.ok) return refusalOutcome(scoped.refusal);
  const userId = scoped.auth.user_id;
  if (userId === undefined) return refusalOutcome(notSignedIn({ success: false, error: 'No user', error_code: 'no_session' }, deps.devMode));

  const plan: NewProject = { name: projectName, branch: pending.branch, isProtected: pending.protected };
  const branches = await settle(() => deps.serviceClient.listBranches(pending.project_id));
  if (!branches.ok) return refusalOutcome(refusalFor(branches.error));

  const branchMissing = !branches.value.some((b) => b.name === plan.branch);
  const noLocalBranch = deps.projectManager.readActiveBranch() === null;
  const envUnpushed = env.value.variables > 0 && deps.fileManager.readEnvMeta(deps.options.envPath).project_id !== pending.project_id;
  // A setup that stopped half way already set keep.lock's tracking: the folder says whether it is shared.
  const share = tracksKeepLock(process.cwd());
  const ctx: RunContext = { org, auth: scoped.auth, userId, env: env.value, dryRun: deps.options.dryRun === true, inGit: isGitRepo(process.cwd()), askShare: false, share };
  if (!branchMissing && !noLocalBranch && !envUnpushed) {
    // Nothing is left to do: the setup is complete, so the marker goes (a dry run changes nothing) and the folder syncs.
    if (!ctx.dryRun) deps.projectManager.clearPendingSetup();
    return syncStep([]);
  }

  const project: ProjectInitResult = { org_id: org.id, project_id: pending.project_id, project_name: projectName, created: false };
  if (ctx.dryRun) return dryRunOutcome(ctx, { id: pending.project_id, name: projectName }, branchJson(plan.branch, plan.isProtected), envUnpushed ? env.value.variables : 0);
  const finished = withEnvHistoryWarning(committed(deps, withScripts(await finishSetup(deps, ctx, project, plan, branchMissing), setup, binName(deps.devMode === true)), share, ctx.dryRun, setup.prAnswer), env.value);
  return finished.kind === 'done' ? { kind: 'done', result: { ...finished.result, created: false, resumed: true } } : finished;
}
