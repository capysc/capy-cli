import ora from '../ui/spinner';
import { signInRequired } from '../auth/agentSignIn';
import { ProjectManager } from '../core/projectManager';
import { FileManager } from '../files/fileManager';
import { AuthService, silentAuthFailureMessage } from '../auth/authService';
import { ServiceClient } from '../service/serviceClient';
import { syncFolderValues } from '../sync/folderValues';
import { SyncEngine } from '../sync/syncEngine';
import { folderDeployConfig } from '../deploy/config';
import { PromptEngine } from '../ui/promptEngine';
import { debugLine } from '../ui/debug';
import { existsSync, unlinkSync, rmSync } from 'fs';
import { basename, join, resolve } from 'path';
import { DRY_RUN_UNSUPPORTED_MESSAGES, refuseDryRunUnsupported } from './pipedValue';
import { createHash, randomUUID } from 'crypto';
import { execSync } from 'child_process';
import inquirer from 'inquirer';
import {
  CliOptions,
  Organization,
  ProjectState,
  KeepFile,
  KeepVariableEntry,
  SyncState,
  AuthResult,
  ProjectInitResult,
  SetupOptions,
  CapyError,
  ERROR_CODES,
  getSyncKeepHash,
  setSyncKeepHash,
} from '../types/index';
import { validateSeedPhrase } from '../crypto/keyManager';
import { offerAgentsSetupAfterInit } from './agentsCommand';
import { askCustomBranchName, askInitialBranchChoice, promptBranchPick, resolveJoinBranch } from '../core/joinBranch';
import {
  resolveBranchFromLocalState,
  selectBranchWithServer,
  branchesFromKeep,
  syncedBranchNames,
} from '../core/branchResolver';
import {
  resolveProjectKey,
  hasOrgKey,
  KeyServiceOps,
} from '../crypto/keyResolver';
import { writeKeepCache, fetchSecretsWithCache, readSecretsLocal, LOCAL_ORG_ID, LOCAL_USER_ID } from '../config/globalConfig';
import { excludeSystemProject, assertProjectNameAllowed } from '../system/reservedProjectName';
import { isLocalOnly } from '../config/profileConfig';
import { resolveLocalProjectKey } from '../core/localUnlock';
import { isMembershipRevokedError } from '../errors/membershipRevoked';
import { isProjectDeletedError } from '../errors/projectDeleted';
import { cleanupOrgData } from '../cleanup/orgCleanup';
import { formatSnippet } from './statusCommand';
import { compareSecrets, hashValue, type DiffResult } from '../sync/compareSecrets';
import { baseHashOf, baselineForSnapshot, changesToMatch, commitFolder, deployConfigToSend, envBlobOf, isStaleBase, keepForEnv, pinnedHashes, remoteHashesFrom, snapshotFrom, uploadKeepOnly, verifiedSnapshotHashes, withDeployConfigSent, type Snapshot } from '../sync/commit';
import {
  conflictFlagsOrExit,
  conflictRefusalFor,
  exitOnConflictRefusal,
  gateConflicts,
  isConflictRefusal,
  hasConflictFlags,
  parseConflictFlags,
  sourceRowsOf,
  type ConflictView,
} from '../sync/conflicts';
import { ACCENT } from '../ui/colors';
import { installSyncHooks } from '../git/syncHooks';
import { tracksKeepLock } from '../git/keepTracking';
import { configureSetupTracking, commitInitialKeep, initialKeepCommitLines, SETUP_COMMIT_FAILED, setupCommitWarning, sharedSetupFiles } from '../git/setupKeep';
import { agentGitAction } from '../git/setupPullRequest';
import { binName } from './binName';
import { printStepFailure, STEP_FAILURE_COPY, stepFailure, type StepFailure } from '../core/stepFailure';
import { applyDiscoveredServices, type DiscoveredService } from './connectors/shared';
import { folderScriptPlan, runReport, wireScripts, type WiredScripts } from '../core/runScripts';
import { pickProjectFolder, chooseSetupSharing, offerSetupPullRequest } from '../ui/projectSetup';
import { isInteractive } from '../ui/interactive';
import { initProjectQuestion, orgProjectQuestion } from '../ui/projectQuestions';
import { setUpScreen, type SetUpScreenInput } from '../ui/setupScreen';
import { NOT_NOW_MESSAGE, choiceFitProblem, fittingChoices, offeredChoices, typedSetUp, type SetUpAnswer } from '../core/setupChoice';
import { reportRepoLinkForCommand } from '../core/repoLinkReporter';
import { orgKeyMissingMessage, orgKeyMissingNextCommand } from '../core/orgKeyMissing';
import { pendingSetupOf, withoutPendingSetup } from '../core/pendingSetup';
import { NEW_PROJECT, answerProblem, chooseOrg, chooseProject, orgChoiceProblem, projectChoiceProblem } from '../core/initPlan';
import { agentResume, agentSetup, signedOutRefusal, type AgentOutcome, type AgentSetupDeps, type LinkedStep } from './agentSetup';
import { refuse, refusalFor, settle } from './projectLifecycleCommand';
import type { Refusal } from './refusal';
import { SETUP_COPY } from '../core/setupCopy';

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

/** What a brand-new project's setup asked before it created anything (see `askNewProjectQuestions`). */
interface NewProjectAnswers {
  readonly projectName: string;
  readonly branchName: string;
  /** This folder has a `.env` with variables and the person said to encrypt and push them. */
  readonly pushLocalEnv: boolean;
}

/**
 * The org project listing's own core: "the lookup failed" and "this org has
 * none" both surface as an empty list, but `projectsUnavailable` says
 * which — a network/auth error must not be read as "you have no projects
 * yet" (that misread is what let `capy connect dokploy --discover` offer
 * only "create new" on a transient lookup failure, silently risking a
 * duplicate project — CAP-657 follow-up). Extracted so `CapyCommand`'s own
 * `listExistingProjectsOrUnavailable` (below, with its spinner/debug
 * wrapping) and `dokploy.ts`'s discovery both call ONE function rather than
 * two copies of this try/catch. `onError` is optional so a caller with no
 * debug-logging concept of its own isn't forced to fake one.
 */
export async function listOrgProjectsOrUnavailable(
  serviceClient: ServiceClient,
  onError?: (err: unknown) => void,
): Promise<{
  existingProjects: Array<{ id: string; name: string; organization_id: string }>;
  projectsUnavailable: boolean;
}> {
  try {
    // Belt-and-braces: the service already hides the org's `_system`
    // project from this listing (CAP-664). Filtered again here so it can
    // never be offered as a bootstrap target even against an older service.
    const existingProjects = excludeSystemProject(await serviceClient.listProjects());
    return { existingProjects, projectsUnavailable: false };
  } catch (err) {
    onError?.(err);
    return { existingProjects: [], projectsUnavailable: true };
  }
}

/** The menu's stand-in when the answers come from `--resolve` instead of a person. */
const PROTOCOL_ACTION = 'protocol';

/** What the menu's "Retrieve all pinned values" says when the pinned snapshot cannot be fetched. */
const PINNED_FETCH_FAILED_MESSAGE = 'Could not fetch pinned values from remote.';

/** What one pass of bare `capy`'s sync did. */
export type SyncOutcome =
  /** Folder, `keep.lock` and Capy agree on every variable: nothing to show, nothing moved. */
  | 'up-to-date'
  /** The person (or the protocol's answers) settled the differences: the folder (and, for "commit", Capy) moved. */
  | 'changed'
  /** The person cancelled or chose "Continue working": nothing was written. */
  | 'stopped';

export class CapyCommand {
  private projectManager: ProjectManager;
  private fileManager: FileManager;
  private authService: AuthService;
  private serviceClient: ServiceClient;
  private syncEngine: SyncEngine;
  private promptEngine: PromptEngine;
  private options: CliOptions;
  private devMode: boolean;

  constructor(options: CliOptions = {}, devMode: boolean = false) {
    this.options = options;
    this.devMode = devMode;
    this.projectManager = new ProjectManager();
    this.fileManager = new FileManager();
    this.authService = new AuthService(undefined, devMode);
    this.serviceClient = new ServiceClient(undefined, devMode);
    this.syncEngine = new SyncEngine();
    this.promptEngine = new PromptEngine();

    this.serviceClient.setTokenProvider((rejected, refusal) => this.authService.getValidToken(rejected, refusal));
  }

  /**
   * Bridge ServiceClient to the KeyServiceOps interface for key resolution.
   */
  private keyServiceOps(): KeyServiceOps {
    return {
      coDecrypt: (orgId, ciphertext) => this.serviceClient.coDecrypt(orgId, ciphertext).then(r => r.plaintext),
      wrapOuterLayer: (orgId, plaintext) => this.serviceClient.wrapOuterLayer(orgId, plaintext).then(r => r.ciphertext),
    };
  }

  /**
   * Emit a dev-mode debug line to stderr. Active whenever the CLI is run
   * via `capy-dev` (devMode=true). Safe to sprinkle throughout the sync
   * flow — silent in production.
   */
  private debug(msg: string, data?: unknown): void {
    debugLine(msg, data);
  }

  /** Format any caught error for debug output, preserving stack and CapyError details. */
  private debugError(label: string, err: unknown): void {
    if (err instanceof CapyError) {
      this.debug(`${label}: CapyError`, {
        message: err.message,
        code: err.code,
        details: err.details,
        stack: err.stack,
      });
    } else if (err instanceof Error) {
      this.debug(`${label}: ${err.name}`, {
        message: err.message,
        stack: err.stack,
      });
    } else {
      this.debug(`${label}: unknown`, String(err));
    }
  }

  /**
   * Off a terminal (or given `--resolve`) nobody can answer the menu: the differences are reported with a
   * `conflict_id` and the rerun's `--resolve` answers decide them (sync/conflicts.ts). Prose goes to stderr so
   * stdout stays free for the payload. A caller at a terminal leaves this unset and gets the menu.
   */
  private get protocol(): boolean {
    return this.options.protocol === true;
  }

  /** What bare `capy` says: stdout for a person, stderr when stdout belongs to the protocol's payload. */
  private say(line: string): void {
    if (this.protocol || this.options.setup?.agentMode === true) console.error(line);
    else console.log(line);
  }

  async execute(folder?: string): Promise<void> {
    // A bad --resolve / --conflict is refused before anything is read.
    conflictFlagsOrExit(this.options.conflictFlags ?? {}, false);
    // Nobody to ask (`--json`, `--non-tty`, no terminal): setting up a folder asks nothing and answers in JSON.
    const forAgent = await this.agentStep();
    if (forAgent !== undefined && forAgent.kind !== 'sync') return this.endForAgent(forAgent);
    // Setup flags typed on a folder that is already a project apply to nothing; the answer says so.
    const ignoredFlags = forAgent?.ignoredFlags ?? [];
    try {
      if (folder !== undefined && resolve(folder) !== process.cwd()) {
        return await this.executeInFolder(folder);
      }
      const projectState = await this.detectOrRecoverProjectState();

      if (projectState === undefined) {
        // First-time setup creates the project and branch on the server and writes .gitignore, keep.lock and hooks
        // as it goes; none of it can be previewed. A dry run refuses before any of it starts.
        if (this.options.dryRun === true) refuseDryRunUnsupported(false, DRY_RUN_UNSUPPORTED_MESSAGES.setup);
        if (folder === undefined && !this.protocol && isInteractive()) {
          const selected = await pickProjectFolder(process.cwd());
          if (selected !== process.cwd()) return await this.executeInFolder(selected);
        }
        const share = await chooseSetupSharing(process.cwd(), !this.protocol);
        if (isLocalOnly()) {
          // Local-only mode: bootstrap a project entirely on this machine
          // (synthetic org, generated projectId) instead of server onboarding.
          await this.initializeProjectLocal(share);
        } else {
          await this.initializeProject(share);
        }
        return;
      }

      await this.syncProject(projectState);
      this.reportIgnoredFlags(ignoredFlags);
      // CAP-697: auth is established by now. Reporting never changes this command's output or exit code.
      if (!isLocalOnly() && projectState.organizationId && projectState.projectId) {
        await reportRepoLinkForCommand({
          cwd: process.cwd(),
          orgId: projectState.organizationId,
          projectId: projectState.projectId,
          projectName: projectState.projectName,
          client: this.serviceClient,
          dryRun: this.options.dryRun === true,
        });
      }
      const { printExpiryWarnings } = await import('./connectors/shared');
      printExpiryWarnings();
    } catch (error: any) {
      this.debugError('execute caught error', error);
      // A conflict off a terminal is the protocol's answer, not a failure: exit 3 with the payload on stdout.
      exitOnConflictRefusal(error);
      const { displayErrorAndExit } = await import('../ui/errorScreen');
      await displayErrorAndExit(error);
    }
  }

  /** Construct every project-scoped reader and writer inside the selected folder, then restore the caller's cwd. */
  private async executeInFolder(folder: string): Promise<void> {
    const previous = process.cwd();
    process.chdir(folder);
    try {
      await new CapyCommand(this.options, this.devMode).execute('.');
    } finally {
      process.chdir(previous);
    }
  }

  /**
   * Agent mode only (`options.setup.agentMode`): the folder is not a project yet, or it is the rerun of a setup that
   * stopped half way. A linked folder otherwise (and local-only mode, and any state that cannot be read) is left to
   * the path below, exactly as it was. Whatever the setup steps read or write, a failure in agent mode ends as a
   * refusal with a code, never as an uncoded error screen.
   */
  private async agentStep(): Promise<AgentOutcome | Extract<LinkedStep, { kind: 'sync' }> | undefined> {
    const setup = this.options.setup;
    if (setup === undefined || !setup.agentMode) return undefined;
    const guarded = await settle(() => this.agentStepUnguarded(setup));
    return guarded.ok ? guarded.value : { kind: 'refusal', refusal: refusalFor(guarded.error) };
  }

  private async agentStepUnguarded(setup: SetupOptions): Promise<LinkedStep | undefined> {
    const detected = await settle(() => this.detectOrRecoverProjectState());
    if (!detected.ok) return { kind: 'refusal', refusal: refusalFor(detected.error) };
    if (detected.value === undefined) return isLocalOnly() ? undefined : agentSetup(this.agentSetupDeps(), setup);
    return agentResume(this.agentSetupDeps(), setup, detected.value);
  }

  /**
   * Bare `capy`'s agent-mode folder setup as a step of `capy setup`: the same run, with its outcome handed back instead
   * of printed. `sync` means the folder is a Capy project already; `undefined` means agent mode is off or local-only.
   */
  async folderSetupOutcome(): Promise<AgentOutcome | Extract<LinkedStep, { kind: 'sync' }> | undefined> {
    return this.agentStep();
  }

  /** For `capy setup`: the linked folder as it stands, with the first branch of a setup that stopped half way when its marker is still there. */
  async linkedFolder(): Promise<{ organizationId?: string; projectId?: string; projectName?: string; activeBranch: string | null; pendingSetup?: { branch: string; protected: boolean } }> {
    const state = await this.detectOrRecoverProjectState();
    const pending = pendingSetupOf(this.projectManager.readSyncState());
    const marked = pending !== undefined && state?.hasKeepFile === true && pending.project_id === state.projectId && pending.org_id === state.organizationId;
    return {
      organizationId: state?.organizationId,
      projectId: state?.projectId,
      projectName: state?.projectName,
      activeBranch: state?.activeBranch ?? null,
      ...(marked ? { pendingSetup: { branch: pending.branch, protected: pending.protected } } : {}),
    };
  }

  /**
   * CAP-981: records the services discovery found on their variables through connect's writer
   * (`applyDiscoveredServices`: `source: "discovery"` connectors), on the service first (a keep-only upload: no value
   * moves, and its reindex updates Keep's home card) and then in the folder. Nothing happens when they are already
   * there, or in local-only mode. Never fails the command that asked: a failure comes back as a code (undefined when
   * recorded or nothing to record).
   */
  async recordDiscoveredServices(found: ReadonlyMap<string, DiscoveredService>): Promise<string | undefined> {
    try {
      if (isLocalOnly()) return undefined;
      const state = await this.detectOrRecoverProjectState();
      if (state?.projectId === undefined) return ERROR_CODES.NO_KEEP_FILE;
      const branch = state.activeBranch;
      if (branch === null || branch === undefined) return ERROR_CODES.NO_ACTIVE_BRANCH;
      const signedOut = await this.signInSilently(state.organizationId);
      if (signedOut !== undefined) return signedOut;
      const now = Math.floor(Date.now() / 1000);
      const apply = (keep: KeepFile): KeepFile => applyDiscoveredServices(keep, branch, found, now);
      const done = await uploadKeepOnly(this.serviceClient, state.projectId, branch, apply);
      if (!done.ok) return done.code;
      const local = this.projectManager.readKeepFile();
      if (local !== null) {
        const next = apply(local);
        if (next !== local) this.fileManager.writeKeepFile(next);
      }
      return undefined;
    } catch (err) {
      return err instanceof CapyError ? err.code : ERROR_CODES.SERVICE_ERROR;
    }
  }

  /**
   * CAP-976: the silent sign-in every command makes before it talks to Capy (cached or refreshed session, never a
   * browser), for the writes that run outside bare `capy`'s own sign-in. Undefined when signed in, else the code.
   */
  private async signInSilently(organizationId: string | undefined): Promise<string | undefined> {
    const forOrg = await this.authService.authenticateSilent(organizationId);
    if (forOrg.success) return undefined;
    return forOrg.error_code ?? ERROR_CODES.AUTH_FAILED;
  }

  /** For `capy setup`: the refusal bare `capy` gives when nobody is signed in, or undefined when someone is. Never a browser. */
  async signedOutRefusal(orgId: string | undefined): Promise<Refusal | undefined> {
    return signedOutRefusal(this.agentSetupDeps(), orgId);
  }

  /** Agent mode: the setup flags that were typed and applied to nothing, as one JSON result. Nothing is printed when there are none. */
  private reportIgnoredFlags(flags: readonly string[]): void {
    if (flags.length === 0) return;
    console.log(JSON.stringify({ ok: true, ignored_flags: flags }, null, 2));
  }

  /** Prints what agent-mode setup ended with: the result, or the coded refusal (exit code and all). */
  private endForAgent(outcome: AgentOutcome): void {
    if (outcome.kind === 'refusal') return refuse(true, outcome.refusal);
    console.log(JSON.stringify(outcome.result, null, 2));
  }

  /** This command's own members, handed to agent-mode setup so it does not copy them. */
  private agentSetupDeps(): AgentSetupDeps {
    return {
      options: this.options,
      devMode: this.devMode,
      authService: this.authService,
      serviceClient: this.serviceClient,
      projectManager: this.projectManager,
      fileManager: this.fileManager,
      keyServiceOps: this.keyServiceOps(),
      decryptLocalEnv: (raw, key) => this.resolveDecryptedLocalEnv(raw, key),
      pushEnv: (localEnv, key, branch, keep, project, auth, encrypt) => this.pushAndEncryptLocalEnv(localEnv, key, branch, keep, project, auth, encrypt),
      configureFolder: (share) => configureSetupTracking(process.cwd(), share),
      prepareSharedSetup: (prAnswer) => {
        const ready = sharedSetupFiles(process.cwd());
        return { gitignore: ready.gitignore, git: agentGitAction(process.cwd(), { files: ready.files, ...(prAnswer === undefined ? {} : { prAnswer }) }) };
      },
      installGitHooks: () => this.installGitHooks(),
    };
  }

  /**
   * Bare `capy`'s sync as a callable step: the same code `capy` runs, not a copy (sync/gate.ts runs it as the
   * first step of every command that writes from a folder). A folder that is not a Capy project yet is left
   * alone: the command that called it refuses that on its own.
   */
  async runSync(): Promise<SyncOutcome> {
    const projectState = await this.detectOrRecoverProjectState();
    if (projectState === undefined) return 'up-to-date';
    const named = this.branchNamedForUnrecordedFolder();
    return named === undefined ? this.syncProject(projectState) : this.syncNamedBranch(projectState, named);
  }

  /**
   * `syncProject` for a folder that had no record of a branch before this run and was given one by name
   * (`options.branchHint`). If the run ends in an error before that branch's `.env` exists, the folder goes back to
   * how it was found: the `.capy/branch` written for the name is cleared (`writeActiveBranch('')`, the one writer), so
   * a branch the person cannot read (403) or could not fetch does not stay recorded and gate every later command.
   * A `ConflictRefusal` is the protocol's stop for a decision, not a failure: the record stays for the rerun.
   * A stop the person chose ("Continue working") is a return value, not an error, so it keeps the record too.
   */
  private async syncNamedBranch(projectState: ProjectState, named: string): Promise<SyncOutcome> {
    try {
      return await this.syncProject(projectState);
    } catch (err) {
      const leftBehind = this.projectManager.readActiveBranch() === named && !existsSync(this.projectManager.getEnvPath(this.options.envPath));
      if (leftBehind && !isConflictRefusal(err)) this.projectManager.writeActiveBranch('');
      throw err;
    }
  }

  /**
   * The project this folder is: keep.lock's, or, when keep.lock was deleted, the one the `.env` metadata names
   * (org, project, branch). `undefined`: not a Capy project yet. The one step `execute()` and `runSync()` share, so the
   * gate syncs a folder exactly as bare `capy` would.
   */
  private async detectOrRecoverProjectState(): Promise<ProjectState | undefined> {
    const detected = await this.projectManager.detectProjectState();
    if (detected.initialized) return detected;
    // Check if .env has metadata we can recover from (e.g. keep.lock was deleted)
    const envMeta = this.fileManager.readEnvMeta(this.options.envPath);
    return envMeta?.org_id && envMeta.project_id
      ? { ...detected, initialized: true, organizationId: envMeta.org_id, projectId: envMeta.project_id, activeBranch: envMeta.branch ?? null }
      : undefined;
  }

  /**
   * Resolve the branch this run operates on. Local signals first — the .env
   * header (what the secrets on disk were actually encrypted for) outranks
   * .capy/branch, and either alone suffices; .capy/* is a gitignored local
   * cache, so its absence is a normal state that gets rebuilt, never errored
   * on. Only when both files exist and genuinely disagree (an interrupted
   * checkout) do we stop — and only after confirming the .capy/branch side
   * names a real branch, so recovery instructions never point at a branch
   * that doesn't exist. With no local signal at all, the server branch list
   * decides: sole branch → use it; otherwise prompt, never preselecting a
   * protected branch (keyed off is_protected, never the branch name).
   *
   * Runs after authentication — the server-assisted steps need a token.
   * localMode skips all server steps; an unknown branch there falls back to
   * the local-mode default (local-only projects have exactly one branch).
   */
  /**
   * Records the branch this folder is on in `.capy/branch` (a gitignored local cache). A dry run leaves it as it was:
   * the branch is still resolved for this run, it is only not written down.
   */
  private rememberActiveBranch(name: string): void {
    if (this.options.dryRun === true) return;
    this.projectManager.writeActiveBranch(name);
  }

  private async resolveActiveBranch(projectState: ProjectState, localMode: boolean, record = true): Promise<string> {
    const envMeta = this.fileManager.readEnvMeta(this.options.envPath);
    const local = resolveBranchFromLocalState({
      envBranch: envMeta.branch,
      fileBranch: this.projectManager.readActiveBranch() ?? undefined,
    });
    this.debug('branch resolution (local signals)', local);

    if (local.kind === 'resolved') {
      if (record && local.rebuildBranchFile) {
        // .capy/branch was missing — rebuild it from the .env header.
        this.rememberActiveBranch(local.branch);
      }
      return local.branch;
    }

    if (local.kind === 'conflict') {
      return this.reconcileBranchConflict(projectState, localMode, local.envBranch, local.fileBranch, record);
    }

    // No .env header and no .capy/branch.
    if (localMode) {
      // Local-only projects operate on a single branch (see localGate); the
      // first run has no files yet, so the local-mode default applies.
      this.rememberActiveBranch(SyncEngine.DEFAULT_BRANCH);
      return SyncEngine.DEFAULT_BRANCH;
    }

    const selected = await selectBranchWithServer({
      listBranches: () => this.serviceClient.listBranches(projectState.projectId!),
      syncedBranches: syncedBranchNames(this.projectManager.readSyncState()),
      preferred: this.branchNamedForUnrecordedFolder(),
      promptPick: (branches, defaultName) =>
        promptBranchPick(!this.protocol, branches, defaultName, 'No branch is checked out in this directory yet.', (names) =>
          // Off a terminal nobody can pick: the run ends with a code and the command that records the choice.
          new CapyError(
            `No branch is checked out in this directory. Run \`capy checkout <branch>\` first (branches: ${names.join(', ')}).`, // COPY-FLAG
            ERROR_CODES.NO_ACTIVE_BRANCH,
            { branches: names },
          )),
    });
    if (record) this.rememberActiveBranch(selected);
    return selected;
  }

  /**
   * The branch an existing project is joined on (see `core/joinBranch.ts`, which discovery shares): the one the person
   * picks from the project's own branch list, never an assumed name. `--branch` answers the question when the project has
   * that branch, and is refused with BRANCH_NOT_FOUND when it does not. Agent mode never gets here: it asks through its
   * form (agentSetup.ts).
   */
  private resolveBootstrapBranch(project: { id: string; name: string }): Promise<string> {
    return resolveJoinBranch({
      project,
      listBranches: () => this.serviceClient.listBranches(project.id),
      createBranch: (name, isProtected) => this.serviceClient.createBranch(project.id, name, isProtected),
      canAsk: !this.protocol,
      named: this.options.setup?.branch,
    });
  }

  /**
   * The branch `capy checkout <branch>` named (`options.branchHint`), when this folder has no EXPLICIT record of a
   * branch: no `.env` file at the env path (so no header either) and no `.capy/branch`. What `deriveActiveBranch` only
   * infers (a sole pinned branch in keep.lock, a sole synced branch) does not count: the person named a branch.
   * Otherwise `undefined`: the branch is picked, or refused off a terminal, as it is for any other folder.
   */
  private branchNamedForUnrecordedFolder(): string | undefined {
    const hint = this.options.branchHint;
    if (hint === undefined) return undefined;
    const recorded =
      this.projectManager.readActiveBranch() !== null || existsSync(this.projectManager.getEnvPath(this.options.envPath));
    return recorded ? undefined : hint;
  }

  /**
   * .env and .capy/branch both exist and disagree — usually an interrupted
   * checkout. Before showing recovery instructions, verify the .capy/branch
   * side is a real branch: if it isn't (stale or foreign cache), the .env
   * header wins and the cache is rebuilt. A genuine conflict is a hard stop
   * with both recovery paths spelled out.
   */
  private async reconcileBranchConflict(
    projectState: ProjectState,
    localMode: boolean,
    envBranch: string,
    fileBranch: string,
    record: boolean,
  ): Promise<string> {
    const knownLocally = new Set([
      ...branchesFromKeep(this.safeReadKeep()),
      ...syncedBranchNames(this.projectManager.readSyncState()),
    ]);
    const fileBranchIsReal = knownLocally.has(fileBranch) || (!localMode && (await this.branchExistsOnServer(projectState, fileBranch)));

    if (!fileBranchIsReal) {
      console.log(`Ignoring stale .capy/branch (${B(fileBranch)} is not a branch in this project); staying on ${B(envBranch)}.`);
      if (record) this.rememberActiveBranch(envBranch);
      return envBranch;
    }

    // Bare `capy` as another command's first step must not end the process: `capy checkout <branch>` is the recovery
    // below, and it runs this first (so exiting would loop); and one folder of a multi-folder run must not end the
    // run. The header outranks `.capy/branch`; a folder run reports it as a coded error instead.
    if (this.options.onBranchMismatch === 'follow-env-header') return envBranch;
    if (this.options.onBranchMismatch === 'throw') {
      throw new CapyError(
        `Local state is inconsistent: .capy/branch says ${fileBranch}, .env was encrypted for ${envBranch}. Run \`capy checkout ${envBranch}\` in this folder.`, // COPY-FLAG
        ERROR_CODES.BRANCH_STATE_INCONSISTENT,
        { env_branch: envBranch, file_branch: fileBranch },
      );
    }

    console.error(`\nLocal state is inconsistent:`);
    console.error(`  .capy/branch says ${B(fileBranch)}`);
    console.error(`  .env was encrypted for ${B(envBranch)}`);
    console.error(`\nThis usually means a previous checkout was interrupted.`);
    console.error(`Recover with: ${B(`capy checkout ${envBranch}`)} (re-sync to the branch .env actually holds)`);
    console.error(`           or: ${B(`capy checkout ${fileBranch}`)} (finish switching to the branch .capy/branch claims)\n`);
    process.exit(1);
  }

  /**
   * Whether the server lists a branch called `name`. Offline it cannot be verified: both files exist, so the
   * conflict is treated as genuine (true) rather than silently discarding one side.
   */
  private async branchExistsOnServer(projectState: ProjectState, name: string): Promise<boolean> {
    try {
      const branches = await this.serviceClient.listBranches(projectState.projectId!);
      return branches.some(b => b.name === name);
    } catch (err) {
      this.debugError('listBranches failed during conflict reconciliation', err);
      return true;
    }
  }

  /** keep.lock contents, or null when absent or corrupt (corruption is reported by the paths that need it). */
  private safeReadKeep(): KeepFile | null {
    try {
      return this.projectManager.readKeepFile();
    } catch {
      return null;
    }
  }

  /**
   * Local-only onboarding: create a project entirely on this machine — no
   * auth, no org selection, no server. Generates a local projectId, writes
   * keep.lock with the synthetic local org, then runs the normal (local-gated)
   * sync so the user can commit their .env.
   */
  private async initializeProjectLocal(share = false): Promise<void> {
    this.debug('initializeProjectLocal start', { cwd: process.cwd() });

    // Unlock now so a missing/locked key fails before we write keep.lock.
    await resolveLocalProjectKey('bootstrap');

    configureSetupTracking(process.cwd(), share);
    const projectName = basename(process.cwd()) || 'local-project';
    const keep: KeepFile = {
      version: '3.0',
      org_id: LOCAL_ORG_ID,
      project_id: randomUUID(),
      project_name: projectName,
      variables: {},
    };
    this.fileManager.writeKeepFile(keep);
    console.log(`Created local project "${projectName}" (this machine only).\n`);

    const projectState = await this.projectManager.detectProjectState();
    const outcome = await this.syncProject(projectState);

    // First setup is the one moment the tracked keep.lock is Capy's to create: when the sync pinned the .env, the
    // file the user commits carries those pins. "up-to-date" (nothing to pin) and "stopped" leave the first write.
    if (outcome === 'changed' && !this.options.dryRun) this.writePinnedKeepOnFirstSetup();
    // Local-only setup asks no Set up step, so package.json is not changed; the run line is still printed (CAP-960).
    if (!this.options.dryRun) this.wireScriptsAfterSetup();
    if (share) await this.commitAndOfferPullRequest();

    // One additional TTY-only prompt at the very end of a successful init —
    // skipped under --dry-run (a dry run must never prompt or write), and a
    // no-op if AGENTS.md/CLAUDE.md already has the section.
    if (!this.options.dryRun) await offerAgentsSetupAfterInit();
  }

  /**
   * Local-only first setup: copies the keep.lock the sync just wrote (the working copy, which `readKeepFile` prefers)
   * into the root file before any setup commit. `syncProject` is shared by every command and leaves the tracked file alone;
   * only this first-setup path writes it.
   */
  private writePinnedKeepOnFirstSetup(): void {
    const pinned = this.safeReadKeep();
    if (pinned === null) return;
    this.fileManager.writeInitialKeepFile(pinned);
  }

  /**
   * A shared setup's last steps in the terminal: the setup commit, then (CAP-954) its pull request. A commit Git refuses
   * is a warning with the commands to run, never a failure of the setup that is already done, and then no PR is offered.
   */
  private async commitAndOfferPullRequest(): Promise<void> {
    try {
      initialKeepCommitLines(commitInitialKeep(process.cwd())).forEach((line) => console.log(`  ${line}`));
    } catch (error) {
      if (!(error instanceof CapyError) || error.code !== SETUP_COMMIT_FAILED.code) throw error;
      const warning = setupCommitWarning(error);
      [warning.message, warning.next, ...warning.commands.map((c) => `  ${c}`)].forEach((line) => console.log(`  ${line}`));
      return;
    }
    if (!this.options.dryRun) (await offerSetupPullRequest(process.cwd(), this.options.setup?.prAnswer)).forEach((line) => console.log(`  ${line}`));
  }

  /** First run in this directory. */
  private async initializeProject(share = false): Promise<void> {
    const completed = await this.runInitialization(share);
    if (!completed) return;
    // CAP-960: before the setup commit, so a shared setup commits package.json with keep.lock.
    if (!this.options.dryRun && !this.envSyncFailed) this.wireScriptsAfterSetup();
    if (share) await this.commitAndOfferPullRequest();
    // The same one-time, TTY-only offer as the local-only init path above —
    // same --dry-run gating.
    if (!this.options.dryRun) await offerAgentsSetupAfterInit();
  }

  /**
   * Resolves which org this init run targets. Each branch (no orgs yet /
   * create new / switch to current / switch to another) returns its answer
   * directly rather than assigning an outer variable, so there is exactly
   * one place `selectedOrg` is bound.
   */
  private async resolveSelectedOrganization(
    orgs: Organization[],
    authResult: AuthResult,
    refreshToken: string | undefined,
  ): Promise<Organization> {
    const CREATE_NEW_ORG = '__create_new__';
    const currentOrgId = authResult.organization_id;
    const currentOrg = orgs.find(o => o.id === currentOrgId);
    const typedOrgId = this.typedOrgId(orgs);

    if (orgs.length === 0) {
      console.log('\nNo organization found. Let\'s create one.');
      return this.createNewOrganization(refreshToken!, authResult.user_id!);
    }

    const orgId = typedOrgId ?? await this.resolveOrgIdChoice(orgs, currentOrgId, CREATE_NEW_ORG);

    if (orgId === CREATE_NEW_ORG) {
      return this.createNewOrganization(refreshToken!, authResult.user_id!);
    }

    if (currentOrg && orgId === currentOrg.id) {
      return currentOrg;
    }

    const target = orgs.find(o => o.id === orgId)!;
    await this.switchToOrganization(refreshToken!, target, authResult.user_id);
    return target;
  }

  /** The organization `--org` names, which answers the question of which one to use; undefined with no `--org`. An unknown or ambiguous one is a coded error. */
  private typedOrgId(orgs: readonly Organization[]): string | undefined {
    const typed = this.options.setup?.org;
    if (typed === undefined) return undefined;
    const choice = chooseOrg(orgs, typed);
    if (choice.kind === 'picked') return choice.org.id;
    if (choice.kind === 'ask') return undefined;
    const problem = orgChoiceProblem(choice, orgs);
    throw new CapyError(problem.message, problem.code, problem.extra);
  }

  /** Asks which org id was chosen. */
  private async resolveOrgIdChoice(
    orgs: Organization[],
    currentOrgId: string | undefined,
    createNewOrgValue: string,
  ): Promise<string> {
    const { orgId } = await inquirer.prompt([{
      type: 'list',
      name: 'orgId',
      message: SETUP_COPY.org.question,
      choices: [
        ...orgs.map(o => ({
          name: o.id === currentOrgId ? `${o.name}  ${ACCENT}← current\x1b[0m` : o.name,
          value: o.id,
        })),
        { name: 'Create new organization +', value: createNewOrgValue },
      ],
      default: currentOrgId,
    }]);
    return orgId;
  }

  /** Switches the active session into `org`, refreshing or re-authenticating as needed. Throws on failure. */
  private async switchToOrganization(refreshToken: string, org: Organization, userId: string | undefined): Promise<void> {
    const orgSpinner = ora('Switching organization...').start();
    const scopedAuth = await this.authService.refreshWithCredentials(refreshToken, org.id, userId);
    if (scopedAuth.success) {
      orgSpinner.succeed(`Organization: ${org.name}`);
      return;
    }
    orgSpinner.text = 'Re-authenticating...';
    this.authService.clearToken();
    const reauthed = await this.authService.authenticate(org.id);
    if (!reauthed.success) {
      orgSpinner.fail('Failed to authenticate with organization');
      throw signInRequired(reauthed.error || 'Organization authentication failed', { reason: reauthed.error_code });
    }
    orgSpinner.succeed(`Organization: ${org.name}`);
  }

  private async runInitialization(share = false): Promise<boolean> {
    this.debug('initializeProject start', { cwd: process.cwd() });
    // A flag that breaks a rule is refused before anything is shown or sent.
    const answerBroken = this.options.setup === undefined ? null : answerProblem(this.options.setup);
    if (answerBroken !== null) throw new CapyError(answerBroken.message, answerBroken.code, answerBroken.extra);
    console.log('Welcome to Capy\n');

    // Check if sync-state has an org hint (e.g. from a recent `capy redeem`)
    const syncState = this.projectManager.readSyncState();
    const orgHint = syncState?.org_id;

    // Authenticate — pass org hint so session scopes to the right org
    const spinner = ora('Logging in...').start();
    const authResult = await this.authService.authenticate(orgHint, { beforeSignIn: () => spinner.stop() });
    this.debug('init authResult', {
      success: authResult.success,
      user_id: authResult.user_id,
      organization_id: authResult.organization_id,
      orgCount: authResult.organizations?.length || 0,
      _auth_method: authResult._auth_method,
      error: authResult.error,
    });

    if (!authResult.success) {
      spinner.fail('Authentication failed');
      throw new CapyError(
        authResult.error || 'Authentication failed',
        ERROR_CODES.AUTH_FAILED
      );
    }

    spinner.succeed(`Authenticated as ${authResult.user_email || authResult.user_first_name} (${authResult._auth_method || 'oauth'})`);

    // Resolve organization
    const orgs = authResult.organizations || [];
    const refreshToken = authResult._refresh_token || this.authService.getToken()?.refresh_token;
    const selectedOrg = await this.resolveSelectedOrganization(orgs, authResult, refreshToken);

    // User has access to an existing org but no local key — they were invited
    // and need to redeem their invite code to receive the shared master key.
    const orgKeyPresent = hasOrgKey(selectedOrg.id, authResult.user_id!);
    if (!orgKeyPresent) {
      // This run ends here with an instruction to run `capy redeem`: remember the user first, as before.
      this.rememberUserInFolder(authResult.user_id);
      throw new CapyError(orgKeyMissingMessage(selectedOrg.name, this.devMode), ERROR_CODES.ORG_KEYS_MISSING, { next_command: orgKeyMissingNextCommand(this.devMode) });
    }

    // Discover existing projects in the org. If any exist, give the user the
    // choice to bootstrap one of them OR create a new project. This is the path
    // a teammate hits when cloning a repo with no committed keep.lock.
    const CREATE_NEW_PROJECT = '__create_new_project__';
    // "The lookup failed" and "this org has none" both end up as an empty list
    // here, and they are not the same fact: one walks the user into creating a
    // second project alongside one they already have. The rail says which.
    const { existingProjects, projectsUnavailable } = await this.listExistingProjectsOrUnavailable();

    // The Set up step (CAP-936, spec 3k §2/§3): one screen, asked before any project question. Answering it is the
    // yes to encrypting the `.env`; "Not now" ends setup here, having created nothing.
    const setUp = await this.resolveSetUpStep(existingProjects.length);
    this.setUpAnswer = setUp;
    if (setUp.choice === 'skip') {
      console.log(`\n${NOT_NOW_MESSAGE}`);
      return false;
    }
    this.encryptConsented = true;

    // `--project` / `--name` answer the question. "Import" asks which existing project; the other choices create one.
    const typedChoice = this.typedProjectChoice(existingProjects, projectsUnavailable, CREATE_NEW_PROJECT);
    const projectChoice = typedChoice ?? (setUp.choice === 'import'
      ? await this.resolveExistingProjectChoice(existingProjects)
      : CREATE_NEW_PROJECT);

    if (projectChoice !== CREATE_NEW_PROJECT) {
      const picked = existingProjects.find(p => p.id === projectChoice)!;
      await this.bootstrapExistingProject(
        picked,
        selectedOrg.id,
        authResult.user_id!,
        share,
      );
      return true;
    }

    // Every question setup asks is asked here, before anything is created on the service or written to this
    // folder: stopping at any of them (Ctrl+C, or declining the .env push) leaves nothing behind.
    const answers = await this.askNewProjectQuestions(selectedOrg);
    if (answers === undefined) return false;
    const { projectName, branchName: initialBranchName } = answers;
    this.rememberUserInFolder(authResult.user_id);

    configureSetupTracking(process.cwd(), share);

    // Initialize project on service
    const initSpinner = ora('Creating project...').start();
    const projectResult = await this.serviceClient.initializeProject(
      projectName,
      selectedOrg.id
    );
    // No branch is named here: it does not exist until it is created below, and that line says its name.
    initSpinner.succeed(`Project created: ${projectName}`); // COPY-FLAG

    const keySpinner = ora('Generating encryption keys...').start();

    // Derive project encryption key from master key (requires server co-decrypt)
    const encryptionKey = await resolveProjectKey(
      selectedOrg.id,
      projectResult.project_id,
      authResult.user_id!,
      this.keyServiceOps(),
    );

    // Create keep file (v3 format)
    const keep: KeepFile = {
      version: '3.0',
      org_id: projectResult.org_id,
      project_id: projectResult.project_id,
      project_name: projectResult.project_name,
      variables: {}
    };

    this.fileManager.writeKeepFile(keep);

    keySpinner.succeed('Project set up (0 secrets)');

    // Create the initial branch the person chose above. `POST /projects` no longer auto-creates
    // one. Protection isn't asked here - branches are unprotected
    // by default and can be protected later via a dedicated action.
    // `--protected` / `--no-protected` answer the protection (never asked here).
    const initialBranchProtected = this.options.setup?.protectedAnswer === 'yes';

    const branchSpinner = ora(`Creating branch ${initialBranchName}...`).start();
    try {
      await this.serviceClient.createBranch(
        projectResult.project_id,
        initialBranchName,
        initialBranchProtected,
      );
    } catch (err) {
      branchSpinner.fail(`Failed to create branch ${initialBranchName}`);
      throw err;
    }
    branchSpinner.succeed(
      initialBranchProtected
        ? `Created protected branch ${initialBranchName}`
        : `Created branch ${initialBranchName}`,
    );

    // The initial branch is what this project is "on" locally going forward.
    this.projectManager.writeActiveBranch(initialBranchName);

    // Update gitignore
    this.fileManager.ensureCapyGitignore();
    console.log('> .gitignore updated (added .env, .capy/)');

    if (!answers.pushLocalEnv) {
      console.log(`\nNo .env file found. Add secrets to .env, then run ${B('capy push')}`);
      console.log('to share them with your team.');

      // Install git hooks
      this.installGitHooks();
      return true;
    }

    // The person already said yes to pushing the existing .env (asked above, before anything was created).
    const rawLocalEnv = this.fileManager.readEnvFile(this.options.envPath);
    const localVarCount = Object.keys(rawLocalEnv).length;

    // Cross-org exfiltration guard — throws a CapyError if any encrypted
    // entry can't be read with this project's key. It needs the project's key, so it can only run now.
    const decryptedLocalEnv = this.resolveDecryptedLocalEnv(rawLocalEnv, encryptionKey);

    const syncSpinner = ora('Syncing local variables...').start();
    const syncResult = await this.pushAndEncryptLocalEnv(
      decryptedLocalEnv, encryptionKey, initialBranchName, keep, projectResult, authResult,
    );

    if (syncResult.ok) {
      syncSpinner.succeed(`Project set up (on ${initialBranchName}, ${localVarCount} secrets)`);

      // Install git hooks
      this.installGitHooks();

      // How to run the app with the decrypted .env is said once setup is done (CAP-960, `wireScriptsAfterSetup`).
      console.log(`\nRun ${B('capy push')} to share your secrets with teammates.`);
    } else {
      const syncError: any = syncResult.error;
      syncSpinner.fail(`Failed to sync variables: ${syncError.message}`);
      console.log(`You can run ${B('capy')} again to retry syncing`);
      if (isStaleBase(syncResult.error)) throw syncResult.error;
      // The .env was not encrypted, so package.json is not changed either (CAP-960): the agent path does the same.
      this.envSyncFailed = true;
    }
    return true;
  }

  /**
   * Everything a brand-new project's setup asks, in the order it asks it: the project's name, its first branch, and,
   * when this folder already has a `.env` with variables, whether to encrypt and push them. Asked before the service
   * creates anything and before anything is written here, so stopping at any question leaves nothing behind.
   * `undefined`: the person declined the `.env` push, so setup ends here, having created nothing.
   */
  private async askNewProjectQuestions(selectedOrg: Organization): Promise<NewProjectAnswers | undefined> {
    // Prompt for project name (`--name` answers it)
    const defaultName = this.projectManager.getDefaultProjectName();
    const projectName = this.options.setup?.name ?? await this.resolveProjectName(defaultName);

    // Defense in depth: the prompt validators above already refuse
    // "_system" (CAP-664), but this is the actual choke point before the
    // service is asked to create anything, so it's checked again here.
    assertProjectNameAllowed(projectName);

    // The first branch: default 'development', or a custom name the user enters. `--branch` answers it.
    const branchName = this.options.setup?.branch ?? await this.resolveInitialBranchName();

    // Check if there's an existing .env file with variables to sync
    const localVarNames = this.localEnvVariableNames();
    if (localVarNames.length === 0) {
      return { projectName, branchName, pushLocalEnv: false };
    }

    // Show found variables (max 5 names, "etc." for 6+)
    const displayNames = localVarNames.length > 5
      ? localVarNames.slice(0, 5).join(', ') + ', etc.'
      : localVarNames.join(', ');
    console.log(`\nFound .env with ${localVarNames.length} secrets:`);
    console.log(`  ${displayNames}`);

    // Confirm before encrypting + pushing — user may not be in the
    // right project on first setup. After this step .env is rewritten
    // with ciphertext, so getting it wrong is painful to recover from.
    // The Set up step already said yes to encrypting them; the confirm is asked only when that step was not.
    const confirmEncrypt = this.encryptConsented || await this.resolveConfirmEncrypt(
      localVarNames.length, projectName, selectedOrg.name, branchName,
    );
    if (!confirmEncrypt) {
      console.log(`\nSkipped. Nothing was created and your .env was not modified.`); // COPY-FLAG
      console.log(`Run ${B('capy')} again from the correct project directory when ready.`); // COPY-FLAG
      return undefined;
    }
    return { projectName, branchName, pushLocalEnv: true };
  }

  /**
   * Persist the user ID to sync state so the next `capy` run can find the user-scoped session file at
   * ~/.capy/auth/sessions/{userId}.json. Without it, sync-state has no user_id, detectProjectState returns
   * undefined, AuthService loads from the unscoped path and finds nothing, and the user is sent through OAuth again.
   * It writes `.capy/`, so setup does it only once the person has answered every question: stopping at one leaves
   * the folder as it was found.
   */
  private rememberUserInFolder(userId: string | undefined): void {
    if (userId) this.projectManager.writeSyncStateUserId(userId);
  }

  /** The names of the variables in this folder's `.env`; empty when there is no `.env`. */
  private localEnvVariableNames(): readonly string[] {
    const localEnvPath = this.projectManager.getEnvPath(this.options.envPath);
    return existsSync(localEnvPath) ? Object.keys(this.fileManager.readEnvFile(this.options.envPath)) : [];
  }

  /**
   * Lists the org's existing (non-system) projects for the bootstrap-or-create
   * choice. "The lookup failed" and "this org has none" both surface as an
   * empty list to the caller, but `projectsUnavailable` says which — a network
   * or auth error must not be read as "you have no projects yet". Wraps the
   * extracted `listOrgProjectsOrUnavailable` (below) with THIS class's own
   * spinner/debug reporting — kept here rather than folded into the
   * extracted core so a caller with no spinner/debug concept of its own
   * (e.g. `dokploy.ts`'s discovery, which reuses the core directly) isn't
   * forced to carry them.
   */
  private async listExistingProjectsOrUnavailable(): Promise<{
    existingProjects: Array<{ id: string; name: string; organization_id: string }>;
    projectsUnavailable: boolean;
  }> {
    const listSpinner = ora('Looking for existing projects...').start();
    const result = await listOrgProjectsOrUnavailable(this.serviceClient, (err) => this.debugError('listProjects failed', err));
    if (!result.projectsUnavailable) {
      listSpinner.stop();
      this.debug('listProjects response', result.existingProjects);
    }
    return result;
  }

  /** Set when the Set up step was answered: its answer is the yes to encrypting the `.env`. */
  private encryptConsented = false;

  /** The first push of the .env failed: setup is not done, so package.json is left alone. */
  private envSyncFailed = false;

  /** The Set up step's answer, once given: `runScripts` says whether package.json's local scripts start with `capy run`. */
  private setUpAnswer: SetUpAnswer | undefined;

  /**
   * CAP-960: the project is set up, so the local scripts in package.json start with `capy run` (unless the person turned
   * it off in the Set up step), then the terminal says how to run the app. A package.json Capy can't write is never a
   * failed setup: it is said, and the run line still printed.
   */
  private wireScriptsAfterSetup(): void {
    const bin = binName(this.devMode);
    let wired: WiredScripts | undefined;
    try {
      wired = wireScripts(process.cwd(), bin, this.setUpAnswer?.runScripts === true);
    } catch (error) {
      this.debugError('wireScripts failed', error);
      wired = undefined;
    }
    const report = runReport(wired, bin);
    console.log(`\n${report.message}`);
    if (report.command !== null) console.log(`  ${B(report.command)}`);
    if (report.note !== undefined) console.log(report.note);
    console.log(`See: https://docs.capy.sc/using/running-your-app`);
  }

  /**
   * The Set up step: the typed `--choice` (with `--discover` / `--deployments`) when given, checked against the folder;
   * otherwise the one-screen question. Only the choices that fit are offered; with one, it is shown as fixed.
   */
  private async resolveSetUpStep(projectCount: number): Promise<SetUpAnswer> {
    const variables = this.localEnvVariableNames().length;
    const setup = this.options.setup;
    const typed = setup === undefined ? undefined : typedSetUp(setup);
    if (typed !== undefined) {
      const misfit = choiceFitProblem(typed.choice, variables, projectCount, setup?.project, NEW_PROJECT);
      if (misfit !== null) throw new CapyError(misfit.message, misfit.code, misfit.extra);
      return typed;
    }
    const fitting = fittingChoices(variables, projectCount);
    // A typed `--project` already says which choice it is: linking an existing project, or creating one.
    if (setup?.project !== undefined) {
      return this.resolveSetUpScreen({ offered: [], fixed: setup.project === NEW_PROJECT ? fitting[0] : 'import', variables, ...this.scriptsRow() });
    }
    const offered = offeredChoices(variables, projectCount);
    return this.resolveSetUpScreen({ offered, fixed: offered.length === 0 ? fitting[0] : undefined, variables, ...this.scriptsRow() });
  }

  /** CAP-960: the Set up step's "Encrypt your local secrets" row, when package.json has local scripts to wrap. */
  private scriptsRow(): { readonly scripts?: readonly string[]; readonly bin?: string } {
    const wrap = folderScriptPlan(process.cwd())?.wrap ?? [];
    return wrap.length === 0 ? {} : { scripts: wrap, bin: binName(this.devMode) };
  }

  /** Shows the one-screen Set up step. */
  private resolveSetUpScreen(input: SetUpScreenInput): Promise<SetUpAnswer> {
    return setUpScreen(input);
  }

  /** "Import": asks which existing project to link this folder to (no "new" here). */
  private async resolveExistingProjectChoice(
    existingProjects: Array<{ id: string; name: string; organization_id: string }>,
  ): Promise<string> {
    const { projectId } = await inquirer.prompt([orgProjectQuestion(existingProjects)]);
    return projectId;
  }

  /** Asks which existing project to bootstrap, or "new". */
  private async resolveProjectChoice(
    existingProjects: Array<{ id: string; name: string; organization_id: string }>,
    createNewProjectValue: string,
  ): Promise<string> {
    const { projectChoice } = await inquirer.prompt([initProjectQuestion(existingProjects, createNewProjectValue)]);
    return projectChoice;
  }

  /** Asks (via the prompt engine) for the new project's name. */
  private async resolveProjectName(defaultName: string): Promise<string> {
    return this.promptEngine.promptForProjectName(defaultName);
  }

  /** The project `--project` / `--name` stand for: an existing project's id, or `newProjectValue`; undefined when neither was typed. An unknown project is a coded error. */
  private typedProjectChoice(
    existingProjects: ReadonlyArray<{ id: string; name: string }>,
    projectsUnavailable: boolean,
    newProjectValue: string,
  ): string | undefined {
    const setup = this.options.setup;
    if (setup === undefined || (setup.project === undefined && setup.name === undefined)) return undefined;
    const wantsExisting = setup.project !== undefined && setup.project !== NEW_PROJECT;
    if (wantsExisting && projectsUnavailable) {
      throw new CapyError('Could not read the projects of this organization, so nothing was created.', ERROR_CODES.PROJECT_LOOKUP_FAILED); // COPY-FLAG
    }
    const choice = chooseProject(existingProjects, setup);
    if (choice.kind === 'unknown' || choice.kind === 'ambiguous') {
      const problem = projectChoiceProblem(choice, undefined);
      throw new CapyError(problem.message, problem.code, problem.extra);
    }
    return choice.kind === 'existing' ? choice.project.id : newProjectValue;
  }

  /** Asks which first branch: 'development' or a custom name. */
  private async resolveInitialBranchName(): Promise<string> {
    const initialBranchChoice = await this.resolveInitialBranchChoice();
    return initialBranchChoice === 'other' ? this.resolveCustomBranchName() : 'development';
  }

  /** Asks whether the initial branch is 'development' or a custom name. */
  private resolveInitialBranchChoice(): Promise<string> {
    return askInitialBranchChoice();
  }

  /** Asks for the custom initial branch name. */
  private resolveCustomBranchName(): Promise<string> {
    return askCustomBranchName();
  }

  /**
   * Cross-org exfiltration guard: any `.env` entry already shaped like an
   * encrypted value must decrypt with THIS project's key, or it was written
   * for a different project and must not be silently carried into this one.
   * Returns a new object — `localEnv` itself is never mutated — with every
   * such entry replaced by its decrypted plaintext. Throws when any entry fails
   * to decrypt.
   */
  private resolveDecryptedLocalEnv(
    localEnv: Readonly<Record<string, string>>,
    encryptionKey: string,
  ): Record<string, string> {
    const encryptedEntries = Object.entries(localEnv)
      .filter(([, value]) => value.startsWith('capy:'));
    if (encryptedEntries.length === 0) {
      return { ...localEnv };
    }

    const foreignKeys = encryptedEntries
      .filter(([, value]) => {
        try {
          this.fileManager.decryptValue(value, encryptionKey);
          return false;
        } catch {
          return true;
        }
      })
      .map(([key]) => key);

    if (foreignKeys.length > 0) {
      console.error(`\nCannot initialize: .env contains ${foreignKeys.length} value(s) encrypted with a different project's key:`);
      for (const key of foreignKeys) {
        console.error(`  ${key}`);
      }
      console.error('\nTo fix: delete the .env file or replace encrypted values with plaintext before initializing a new project.');
      throw new CapyError(
        'Cannot push secrets encrypted with a different project\'s key to a new org',
        ERROR_CODES.PERMISSION_DENIED,
        { foreignKeys }
      );
    }

    // Values are encrypted but belong to this project — decrypt them for push
    return {
      ...localEnv,
      ...Object.fromEntries(
        encryptedEntries.map(([key, value]) => [key, this.fileManager.decryptValue(value, encryptionKey)]),
      ),
    };
  }

  /** Asks to confirm encrypting + pushing the local .env. */
  private async resolveConfirmEncrypt(
    localVarCount: number,
    projectName: string,
    orgName: string,
    initBranch: string,
  ): Promise<boolean> {
    const { confirmEncrypt } = await inquirer.prompt([{
      type: 'confirm',
      name: 'confirmEncrypt',
      message: SETUP_COPY.encrypt.question(SETUP_COPY.encrypt.secrets(localVarCount), B(projectName), orgName, B(initBranch)),
      default: true,
    }]);
    return confirmEncrypt;
  }

  /**
   * Encrypts `localEnv`, pushes it to the newly created project, and rewrites
   * the local `.env` to ciphertext. Never throws: every checkpoint below
   * ("reached Keep" / "plaintext backed up" / ".env rewritten") is captured in
   * the RETURNED result exactly as far as execution got, since a caller that
   * swallows a mid-sync failure still has to report precisely which of those
   * three things happened before it did — a `let` mutated as each step
   * completes would say the same thing, but only by being reassigned; nesting
   * the failure branches says it by construction instead.
   */
  private async pushAndEncryptLocalEnv(
    localEnv: Readonly<Record<string, string>>,
    encryptionKey: string,
    initBranch: string,
    keep: KeepFile,
    projectResult: ProjectInitResult,
    authResult: AuthResult,
    encrypt = true,
  ): Promise<
    | { ok: true }
    | { ok: false; error: unknown; pushedToKeep: boolean; backupWritten: boolean; envRewritten: boolean }
  > {
    try {
      const { deriveResourceId } = await import('../crypto/resourceId');
      const { Encryptor } = await import('../crypto/encryptor');

      // Derive the encrypted env blob and keep.lock hashes from localEnv —
      // built once as plain values, never mutated in place.
      const derivedEntries = Object.entries(localEnv).map(([key, value]) => {
        const resourceId = deriveResourceId(initBranch, key);
        return {
          key,
          envLine: `${key}=capy:${resourceId}:${Encryptor.encrypt(value, encryptionKey)}`,
          pushedVar: {
            resource_id: resourceId,
            value_hash: createHash('sha256').update(value).digest('hex').slice(0, 16),
          },
        };
      });
      const envBlob = derivedEntries.map((e) => e.envLine).join('\n');
      const pushedVars = Object.fromEntries(derivedEntries.map((e) => [e.key, e.pushedVar]));

      const updatedKeep = this.syncEngine.mergeWithKeep(keep, pushedVars, initBranch);
      const keepJson = JSON.stringify(updatedKeep);

      const initPushResult = await this.serviceClient.pushSecrets(
        projectResult.project_id,
        keepJson,
        envBlob,
        initBranch,
        undefined,
        SyncEngine.computeKeepHash(keep, initBranch),
        folderDeployConfig(process.cwd()),
      );
      // pushedToKeep is true for every outcome from here down.

      try {
        // Prefer the server's copy — it carries server-assigned changed_at
        this.fileManager.writeInitialKeepFile(
          SyncEngine.adoptServerKeep(initPushResult.keep_file, updatedKeep, initBranch),
        );

        // Cache encrypted blob locally
        const initKeepHash = SyncEngine.computeKeepHash(updatedKeep, initBranch);
        writeKeepCache(projectResult.org_id, projectResult.project_id, initKeepHash, envBlob);

        this.fileManager.writeSyncState({
          last_sync: new Date().toISOString(),
          synced_variables: Object.keys(localEnv),
          user_id: authResult.user_id,
          keep_hash: setSyncKeepHash(null, initBranch, initKeepHash),
        });
      } catch (error) {
        return { ok: false, error, pushedToKeep: true, backupWritten: false, envRewritten: false };
      }

      // "Skip for now": the values reached Capy, the .env keeps them in plain text and gets only its header.
      if (!encrypt) {
        try {
          this.fileManager.writeEnvHeader(updatedKeep, initBranch, this.options.envPath);
        } catch (error) {
          return { ok: false, error, pushedToKeep: true, backupWritten: false, envRewritten: false };
        }
        return { ok: true };
      }

      try {
        // Backup plaintext .env before encrypting
        this.fileManager.backupPlaintextEnv(this.options.envPath, (line) => this.say(line));
      } catch (error) {
        return { ok: false, error, pushedToKeep: true, backupWritten: false, envRewritten: false };
      }
      // backupWritten is true for every outcome from here down.

      try {
        // Encrypt the local .env file
        this.fileManager.writeEncryptedEnvFile(localEnv, encryptionKey, undefined, updatedKeep, initBranch);
      } catch (error) {
        return { ok: false, error, pushedToKeep: true, backupWritten: true, envRewritten: false };
      }

      return { ok: true };
    } catch (error) {
      // Either building the blob/keep or the initial push itself failed —
      // nothing reached Keep.
      return { ok: false, error, pushedToKeep: false, backupWritten: false, envRewritten: false };
    }
  }

  /**
   * Bootstrap an existing project into the current directory.
   *
   * Used when the user lands in a directory with no keep.lock and picks an
   * existing project from the org's project list. Pulls the latest keep.json
   * + env_blob for the project's branch (see `resolveBootstrapBranch`) from the server, decrypts each
   * variable, writes keep.lock + encrypted .env. After this returns, the
   * directory looks identical to one that did `capy push` from scratch.
   */
  private async bootstrapExistingProject(
    project: { id: string; name: string; organization_id: string },
    orgId: string,
    userId: string,
    share = false,
  ): Promise<void> {
    const branch = await this.resolveBootstrapBranch(project);
    this.rememberUserInFolder(userId);
    const encryptionKey = await resolveProjectKey(orgId, project.id, userId, this.keyServiceOps());

    const fetchSpinner = ora(`Pulling ${project.name} (${branch})...`).start();

    const fetched = await this.serviceClient.getDecryptData(
      project.id,
      branch,
      undefined, // ask for latest
      true,
    ).then(
      (data) => ({ ok: true as const, data }),
      (err: any) => ({ ok: false as const, err }),
    );
    if (!fetched.ok && !(fetched.err instanceof CapyError && fetched.err.details?.status === 404 && fetched.err.code === ERROR_CODES.NO_SECRETS)) {
      fetchSpinner.fail(`Failed to pull from ${B(project.name)}.`);
      throw fetched.err;
    }
    const decryptData = fetched.ok ? fetched.data : undefined;
    if (!decryptData?.keep_file) {
      fetchSpinner.stop();
      const stub: KeepFile = {
        version: '3.0',
        org_id: orgId,
        project_id: project.id,
        project_name: project.name,
        variables: {},
      };
      configureSetupTracking(process.cwd(), share);
      this.fileManager.writeKeepFile(stub);
      this.projectManager.writeActiveBranch(branch);
      this.fileManager.ensureCapyGitignore();
      console.log(`\n${B(project.name)} has no secrets yet on ${B(branch)}.`);
      console.log(`Add secrets to .env, then run ${B('capy push')}.`);
      this.installGitHooks();
      return;
    }

    // Parse the keep.json the server sent us
    // Make sure project metadata is consistent (server's keep.json may have
    // been written before project_name existed in the schema)
    const serverKeep: KeepFile = {
      ...(JSON.parse(decryptData.keep_file) as KeepFile),
      org_id: orgId,
      project_id: project.id,
      project_name: project.name,
    };

    // Decrypt the env blob into plaintext
    const plaintext: Record<string, string> = Object.fromEntries(
      Object.entries(decryptData.env_content ? this.fileManager.parseEnvContent(decryptData.env_content) : {}).flatMap(([key, value]) => {
        try {
          return [[key, this.fileManager.decryptValue(value, encryptionKey)] as const];
        } catch {
          // Skip undecryptable (user lacks variable-level permission)
          return [];
        }
      }),
    );

    // A folder joining an existing project may already contain its own values. Bind the selected
    // project and branch, then let the ordinary reconciliation preserve edits and resolve conflicts.
    const existingEnv = this.fileManager.readEnvFile(this.options.envPath);
    const hasLocalValues = Object.keys(existingEnv).length > 0;
    if (hasLocalValues) this.resolveDecryptedLocalEnv(existingEnv, encryptionKey);
    configureSetupTracking(process.cwd(), share);
    this.fileManager.writeKeepFile(serverKeep);
    this.projectManager.writeActiveBranch(branch);
    this.fileManager.ensureCapyGitignore();
    if (hasLocalValues) {
      fetchSpinner.stop();
      await this.syncProject(await this.projectManager.detectProjectState());
      return;
    }
    this.fileManager.writeEncryptedEnvFile(plaintext, encryptionKey, this.options.envPath, serverKeep, branch);

    this.fileManager.writeSyncState({
      last_sync: new Date().toISOString(),
      synced_variables: Object.keys(plaintext),
      user_id: userId,
      keep_hash: setSyncKeepHash(null, branch, SyncEngine.computeKeepHash(serverKeep, branch)),
    });

    fetchSpinner.succeed(
      `Pulled ${Object.keys(plaintext).length} secret(s) from ${B(project.name)} (${branch})`,
    );

    this.installGitHooks();
  }

  /**
   * Install git hooks (post-checkout, post-merge) — see ../git/syncHooks.
   * No pre-push hook.
   */
  private installGitHooks(): void {
    if (!tracksKeepLock(process.cwd())) return;
    try {
      const gitDir = execSync('git rev-parse --git-dir', { stdio: 'pipe', encoding: 'utf-8' }).trim();
      installSyncHooks(gitDir, this.devMode ? 'capy-dev' : 'capy');
    } catch (err) {
      // CAP-980: keep.lock is tracked here, so this is a git repo: hooks that could not be installed are said.
      const bin = binName(this.devMode);
      printStepFailure(stepFailure(err instanceof CapyError ? err.code : ERROR_CODES.PERMISSION_DENIED, STEP_FAILURE_COPY.hooksNotInstalled, bin, bin));
    }
  }

  /**
   * Clear local UX state after a CONFIRMED kick from the org.
   *
   * Implementation lives in `../cleanup/orgCleanup.ts` so `redeemCommand`
   * can use the same destructive logic on a confirmed-kick co-decrypt
   * failure. The gate predicate
   * (`../errors/membershipRevoked.ts:isMembershipRevokedError`) MUST be
   * checked at every call site before invoking — bare 403s (token-scope
   * mismatch, transient WorkOS, route-level rechecks, branch RBAC) must
   * leave local state intact.
   *
   * No method here — call sites import `cleanupOrgData` directly.
   */

  private displayHeader(projectName: string, orgName: string, userName: string, branch?: string): void {
    const grey = (s: string) => `\x1b[90m${s}\x1b[0m`;
    const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

    // Shimmer effect: continuous gradient matching Capy brand
    // #3a5555 → #688795 → #a06b6b → #b1aa92 → #3a5555
    const shimmer = (s: string) => {
      const stops = [
        [58, 85, 85],    // #3a5555
        [104, 135, 149], // #688795
        [160, 107, 107], // #a06b6b
        [177, 170, 146], // #b1aa92
        [58, 85, 85],    // #3a5555
      ];
      const len = s.replace(/ /g, '').length;
      return s.split('').map((ch, position) => {
        if (ch === ' ') return ch;
        const charIdx = s.slice(0, position).replace(/ /g, '').length;
        const t = len > 1 ? charIdx / (len - 1) : 0;
        // Interpolate between gradient stops
        const segment = t * (stops.length - 1);
        const i = Math.floor(segment);
        const f = segment - i;
        const a = stops[Math.min(i, stops.length - 1)];
        const b = stops[Math.min(i + 1, stops.length - 1)];
        const r = Math.round(a[0] + (b[0] - a[0]) * f);
        const g = Math.round(a[1] + (b[1] - a[1]) * f);
        const bl = Math.round(a[2] + (b[2] - a[2]) * f);
        return `\x1b[38;2;${r};${g};${bl}m${ch}\x1b[0m`;
      }).join('');
    };

    const notCreated = grey('not yet created');
    const capy = [
      '   █▄▄▅▅▅▄▄█',
      '   ▅▅█████▅▅',
      '  ▟█████████▙',
      ' ▟█████ █████▙',
      '▐█████▄█▄█████▌',
    ];

    const info = [
      `Project:      ${projectName === 'not yet created' ? notCreated : bold(projectName)}`,
      `Organization: ${orgName === 'not yet created' ? notCreated : orgName}`,
      `Branch:       ${branch}`,
      '',
      shimmer(`Welcome ${userName}`),
    ];

    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
    const capyWidth = Math.max(...capy.map(l => l.length));
    const infoWidth = Math.max(...info.map(l => stripAnsi(l).length));
    const gap = 3;
    const maxLen = infoWidth + gap + capyWidth + 2;

    console.log('');
    console.log(grey('Capy CLI'));
    console.log(grey('\u250c' + '\u2500'.repeat(maxLen) + '\u2510'));

    const totalRows = Math.max(info.length, capy.length);
    Array.from({ length: totalRows }, (_, i) => i).forEach((i) => {
      const left = i < info.length ? info[i] : '';
      const right = i < capy.length ? capy[i] : '';
      const leftPad = infoWidth - stripAnsi(left).length;
      const rightPad = capyWidth - right.length;
      // Per-character brown variation for fur texture
      const blackBg: Record<number, Set<number>> = {
        1: new Set([3, 4, 10, 11]), // eyes (top 3/8 of ▅▅ pairs)
        4: new Set([6, 8]),         // mouth (top half of ▄ chars)
      };
      const nose: Record<number, Set<number>> = {
        3: new Set([7]),            // nose top (space → solid black █)
      };
      const furry = (s: string, row: number) => s.split('').map((ch, col) => {
        if (nose[row]?.has(col)) return `\x1b[38;2;0;0;0m█\x1b[0m`;
        if (ch === ' ') return ch;
        const v = Math.random() * 40 - 20; // ±20 variation
        const r = Math.round(150 + v);
        const g = Math.round(115 + v * 0.7);
        const b = Math.round(80 + v * 0.5);
        const bg = blackBg[row]?.has(col) ? '\x1b[48;2;0;0;0m' : '';
        return `${bg}\x1b[38;2;${r};${g};${b}m${ch}\x1b[0m`;
      }).join('');
      console.log(`${grey('\u2502')} ${left}${' '.repeat(leftPad)}${' '.repeat(gap)}${furry(right, i)}${' '.repeat(rightPad + 1)}${grey('\u2502')}`);
    });

    console.log(grey('\u2514' + '\u2500'.repeat(maxLen) + '\u2518'));
    console.log('');
  }

  /** An absent .env has no local input to resolve. In protocol mode, retrieve the verified Keep values. */
  private retrievesMissingEnvByProtocol(): boolean {
    if (!this.protocol || this.options.dryRun === true || this.options.envPath !== undefined) return false;
    if (hasConflictFlags(parseConflictFlags(this.options.conflictFlags ?? {}))) return false;
    return !existsSync(this.projectManager.getEnvPath());
  }

  /**
   * Bare `capy`'s sync, then (CAP-976) the folder's `.capy/deploy.json` to Capy when it differs from the one last
   * sent for this branch, even when no secret changed: Capy's copy is what the Keep home card's deploy targets are
   * indexed from. Never fails the sync.
   */
  private async syncProject(projectState: ProjectState, retried: boolean = false): Promise<SyncOutcome> {
    const outcome = await this.syncProjectValues(projectState, retried);
    if (outcome !== 'stopped') {
      const unsent = await this.sendDeployConfig(projectState);
      if (unsent !== undefined) printStepFailure(unsent);
    }
    return outcome;
  }

  /**
   * The folder's deploy.json, when it has changed since it was last sent for this branch (see `syncProject`). CAP-980:
   * a send that fails is not marked sent (the next `capy` sends it again) and comes back as a step failure, AUTH_FAILED
   * included, instead of being dropped. Undefined when sent or when there was nothing to send.
   */
  async sendDeployConfig(projectState?: ProjectState): Promise<StepFailure | undefined> {
    const bin = binName(this.devMode);
    const failed = (code: string) => stepFailure(code, STEP_FAILURE_COPY.deployConfigNotSent, bin, bin);
    try {
      const state = projectState ?? await this.detectOrRecoverProjectState();
      const branch = state?.activeBranch;
      if (isLocalOnly() || state?.projectId === undefined || branch === null || branch === undefined) return undefined;
      const config = deployConfigToSend(this.projectManager.readSyncState(), branch, process.cwd());
      if (config === undefined) return undefined;
      const signedOut = await this.signInSilently(state.organizationId);
      if (signedOut !== undefined) return failed(signedOut);
      const done = await uploadKeepOnly(this.serviceClient, state.projectId, branch, (keep) => keep, config);
      if (!done.ok) return failed(done.code);
      const current = this.projectManager.readSyncState();
      if (current !== null) this.fileManager.writeSyncState({ ...current, ...withDeployConfigSent(current, branch, config) });
      return undefined;
    } catch (err) {
      return failed(err instanceof CapyError ? err.code : ERROR_CODES.SERVICE_ERROR);
    }
  }

  private async syncProjectValues(projectState: ProjectState, retried: boolean = false): Promise<SyncOutcome> {
    this.debug('syncProject start', {
      initialized: projectState.initialized,
      organizationId: projectState.organizationId,
      projectId: projectState.projectId,
      projectName: projectState.projectName,
      activeBranch: projectState.activeBranch,
      userId: projectState.userId,
      cwd: process.cwd(),
    });

    // Local-only mode: no identity provider, no server. Identity is the fixed
    // synthetic local/local pair; the key is unwrapped from the passphrase
    // session. Everything below this point is shared with the server path,
    // gated by `localMode` at the few seams that would otherwise call out.
    const localMode = isLocalOnly();

    const folderOnly = !localMode && !tracksKeepLock(process.cwd());

    const { authResult, branch } = await (async (): Promise<{ authResult: AuthResult; branch: string }> => {
      if (localMode) {
        const localBranch = await this.resolveActiveBranch(projectState, true);
        // The banner is for a person: answering by protocol leaves stdout free for the payload (CAP-717).
        if (!this.protocol) {
          this.displayHeader(
            projectState.projectName || 'local project',
            'local (this machine only)',
            'local',
            localBranch,
          );
        }
        return { authResult: { success: true, user_id: LOCAL_USER_ID }, branch: localBranch };
      }

      // Load user-scoped session if we know who last synced this project
      if (projectState.userId) {
        this.authService.setSessionUserId(projectState.userId);
      }

      // Authenticate — try silent first, then interactive if needed.
      const spinner = ora('Authenticating...', this.options.quiet === true).start();
      const result = await (async (): Promise<AuthResult> => {
        const silent = await this.authService.authenticateSilent(projectState.organizationId);
        if (silent.success) return silent;

        // If silent auth failed, try without a specific org to use any valid session
        const silentAny = await this.authService.authenticateSilent();
        if (silentAny.success) return silentAny;

        // If still no session, fall through to interactive auth — except on
        // network failures: a browser round-trip can't fix an unreachable
        // service, and bouncing to OAuth there hides the real problem.
        const refreshFailure = this.authService.getLastRefreshFailure();
        if (refreshFailure?.reason === 'network') {
          spinner.fail('Could not reach the Capy service to refresh your session');
          throw new CapyError(
            `Failed to connect to ${B('Capy')} service. Please check your internet connection.`,
            ERROR_CODES.NETWORK_ERROR,
            { detail: refreshFailure.detail }
          );
        }
        // A command that runs this as its first step and has no one to sign in (piped, --json, an agent) is told why instead
        // of being sent to a browser.
        if (this.options.silentAuthOnly === true) {
          spinner.fail('Authentication failed');
          throw signInRequired(silentAuthFailureMessage(silentAny), { reason: silentAny.error_code });
        }
        if (refreshFailure?.reason === 'session_ended') {
          // Say why the browser is about to open instead of silently bouncing.
          spinner.text = 'Session expired — opening your browser to sign in again...';
        }
        return this.authService.authenticate(projectState.organizationId);
      })();

      this.debug('authResult', {
        success: result.success,
        user_id: result.user_id,
        organization_id: result.organization_id,
        _auth_method: result._auth_method,
        error: result.error,
      });

      if (!result.success) {
        spinner.fail('Authentication failed');
        throw signInRequired(result.error || 'Authentication failed', { reason: result.error_code });
      }

      // Persist user ID to sync state immediately (a dry run changes nothing, not even that)
      if (!folderOnly && result.user_id && this.options.dryRun !== true) {
        this.projectManager.writeSyncStateUserId(result.user_id);
      }

      spinner.succeed(`Authenticated as ${result.user_email || result.user_first_name} (${result._auth_method || 'oauth'})`);

      // Branch resolution needs a token (server-assisted steps: branch list,
      // conflict validation, fresh-clone prompt) — so it runs post-auth.
      const resolvedBranch = await this.resolveActiveBranch(projectState, false, !folderOnly);

      const orgName = result.organization_name
        || result.organizations?.find(o => o.id === result.organization_id)?.name
        || (result.organizations?.length === 0 ? 'not yet created' : result.organization_id)
        || 'not yet created';

      if (!this.protocol) {
        this.displayHeader(
          projectState.projectName || 'not yet created',
          orgName,
          result.user_first_name || result.user_email || '',
          resolvedBranch,
        );
      }

      const token = this.authService.getToken();
      if (!token) {
        throw new CapyError(
          'You do not have access to this project\'s organization.\n\n' +
          'Ask the project owner to invite you, or run capy in a different directory to create your own project.',
          ERROR_CODES.PERMISSION_DENIED
        );
      }
      return { authResult: result, branch: resolvedBranch };
    })();

    const encryptionKey = await (async (): Promise<string> => {
      try {
        return localMode
          ? await resolveLocalProjectKey(projectState.projectId!)
          : await resolveProjectKey(
              projectState.organizationId!,
              projectState.projectId!,
              authResult.user_id!,
              this.keyServiceOps(),
            );
      } catch (err: any) {
        // Confirmed kick → destructive local cleanup (wraps key, user dir,
        // project caches, keep.lock). Any other error path — bare 403,
        // network blip, etc. — leaves local state untouched. The single
        // gate predicate lives in errors/membershipRevoked.ts. Never runs in
        // local mode (no server, no membership).
        if (!localMode && isMembershipRevokedError(err)) {
          cleanupOrgData(projectState.organizationId!, projectState.userId);
        }
        throw err;
      }
    })();

    // Read keep.lock. The file is git-owned (CAP-303): the fetch below never
    // rewrites an existing keep.lock — `currentKeep` (returned by the fetch
    // IIFE below) only differs from this initial read in the bootstrap case
    // (no local file → reconstructed from the server, where `pinned` is
    // empty anyway) — and the diff table always reflects what was actually
    // pinned on this machine.
    const initialKeep = this.projectManager.readKeepFile();
    this.debug('keep.lock', initialKeep ? {
      version: initialKeep.version,
      org_id: initialKeep.org_id,
      project_id: initialKeep.project_id,
      variableCount: Object.keys(initialKeep.variables).length,
      variables: Object.keys(initialKeep.variables),
    } : 'NOT FOUND');

    // readKeepFile() prefers the untracked working copy (.capy/keep.lock), so a
    // deleted tracked keep.lock still reads as "present" and the server
    // bootstrap below is skipped. Put the tracked file back from the working
    // copy (what writeKeepFile last wrote there) so `capy run` and project
    // detection find the project again. writeKeepFile only creates a missing
    // tracked file; an existing one is never touched (CAP-303).
    if (!folderOnly && initialKeep && this.options.dryRun !== true && !existsSync(this.projectManager.getKeepPath())) {
      this.debug('tracked keep.lock missing, restoring it from .capy/keep.lock');
      this.fileManager.writeKeepFile(initialKeep);
    }

    const pinned = pinnedHashes(initialKeep, branch);
    this.debug('pinned', pinned);

    // Read local .env and compute hashes. A read/decrypt failure that isn't a
    // typed CapyError is swallowed (debug-logged only) exactly as before —
    // in every case that can actually happen, nothing had been accumulated
    // yet when it's thrown, so falling back to empty objects is the same
    // partial state the old `for` loop's mutation would have left behind.
    const { localPlaintext, localHashes } = ((): {
      localPlaintext: Record<string, string>;
      localHashes: Record<string, string>;
    } => {
      try {
        const rawLocal = this.fileManager.readEnvFile(this.options.envPath);
        this.debug('.env keys', Object.keys(rawLocal));
        const plaintext = Object.fromEntries(
          Object.entries(rawLocal).map(([key, value]) => [
            key,
            value.startsWith('capy:') ? this.decryptLocalEnvValueForSync(key, value, encryptionKey) : value,
          ]),
        );
        const hashes = Object.fromEntries(
          Object.entries(plaintext).map(([key, value]) => [key, hashValue(value)]),
        );
        this.debug('local hashes', hashes);
        return { localPlaintext: plaintext, localHashes: hashes };
      } catch (error: any) {
        if (folderOnly || error instanceof CapyError) throw error;
        this.debugError('.env read failed', error);
        return { localPlaintext: {}, localHashes: {} };
      }
    })();

    // Fetch remote secrets. In local-only mode there is no remote — skip the
    // fetch entirely and reuse the existing offline path (networkAvailable
    // false → empty remote → pinned-vs-local comparison only). Returns
    // `currentKeep` (bootstrapped from the server when there was no local
    // file at all — see the comment above `initialKeep`) rather than
    // reassigning it, and `networkAvailable`/`remotePlaintext`/`remoteHashes`
    // likewise, in place of the `let`s and in-loop mutation this used to be.
    const { currentKeep, networkAvailable, remotePlaintext, remoteHashes, seenSnapshot, verifiedRemote } = await (async (): Promise<{
      currentKeep: KeepFile | null;
      networkAvailable: boolean;
      remotePlaintext: Record<string, string>;
      remoteHashes: Record<string, string>;
      /** The server read the user is shown (and decides against); the commit is planned against it. */
      seenSnapshot: Snapshot | undefined;
      verifiedRemote: Record<string, string> | null;
    }> => {
      const noRemote = { remotePlaintext: {}, remoteHashes: {}, seenSnapshot: undefined, verifiedRemote: null };
      if (localMode) {
        return { currentKeep: initialKeep, networkAvailable: false, ...noRemote };
      }

      const fetchSpinner = ora('Fetching remote secrets...', this.options.quiet === true).start();
      try {
        // Always ask for the latest remote blob for this branch (no keep_hash).
        // The server returns the env_blob AND the latest keep.json — used only
        // to bootstrap a missing keep.lock (never to rewrite an existing one).
        this.debug('getDecryptData request', {
          projectId: projectState.projectId,
          branch,
          keepHash: undefined,
          includeLatestHash: true,
        });
        const decryptData = await this.serviceClient.getDecryptData(
          projectState.projectId!,
          branch,
          undefined, // no keep_hash — get latest for this branch
          true,      // includeLatestHash
        );
        this.debug('getDecryptData response', {
          hasEnvContent: !!decryptData.env_content,
          envContentLength: decryptData.env_content?.length || 0,
          keepHash: decryptData.keep_hash,
          hasKeepFile: !!decryptData.keep_file,
        });

        // Lines this key cannot decrypt are left out of the comparison (and kept verbatim by a commit).
        const snapshot = snapshotFrom(decryptData, branch, encryptionKey, this.fileManager);
        if (folderOnly && (
          (snapshot.keep === undefined && (decryptData.keep_file || decryptData.env_content?.trim())) ||
          (snapshot.keep !== undefined && (snapshot.keep.org_id !== projectState.organizationId || snapshot.keep.project_id !== projectState.projectId))
        )) {
          throw new CapyError('Capy returned an unreadable snapshot or one for a different project.', ERROR_CODES.INVALID_FORMAT);
        }
        const remotePlaintext = Object.fromEntries(
          Object.entries(snapshot.entries).flatMap(([key, entry]) => (entry.plaintext === undefined ? [] : [[key, entry.plaintext] as const])),
        );
        const remoteHashes = remoteHashesFrom(snapshot);
        this.debug('remote hashes', remoteHashes);

        // Bootstrap only (CAP-303): an existing keep.lock is git-owned and is
        // never overwritten outside an explicit user action — the old silent
        // "self-heal" adopted whatever the last pusher's file looked like and
        // could erase branches the pusher didn't have. Reconstruction from the
        // server is only legitimate when there is no local file at all.
        const bootstrappedKeep = ((): KeepFile | null => {
          if (!decryptData.keep_file || initialKeep) return initialKeep;
          const serverKeep = JSON.parse(decryptData.keep_file) as KeepFile;
          this.debug('bootstrap: no local keep.lock, reconstructing from server');
          if (!folderOnly && this.options.dryRun !== true) this.fileManager.writeKeepFile(serverKeep);
          return serverKeep;
        })();
        fetchSpinner.stop();
        return {
          currentKeep: bootstrappedKeep, networkAvailable: true, remotePlaintext, remoteHashes, seenSnapshot: snapshot,
          verifiedRemote: verifiedSnapshotHashes(snapshot, branch),
        };
      } catch (err: any) {
        this.debugError('remote fetch failed', err);
        // CAP-729: a deleted project is not "offline". Stop here: the error screen names it and says how to restore it.
        if (isProjectDeletedError(err)) {
          fetchSpinner.stop();
          throw err;
        }
        // 403 may be one of two different cases:
        //   (a) User was kicked from the org — confirmed by an explicit
        //       `code: 'MEMBERSHIP_REVOKED'` from the server. Destructive
        //       cleanup runs (key.enc, user dir, project caches, keep.lock).
        //   (b) Anything else — branch-level denial, WorkOS hiccup, token-scope
        //       mismatch, route-handler 403. DO NOT cleanup. The wrapped M and
        //       all other local state stay intact; the user can retry.
        if (err instanceof CapyError) {
          const status = err.details?.status;
          if (status === 403) {
            if (isMembershipRevokedError(err)) {
              fetchSpinner.fail('Access denied — you have been removed from this organization.');
              cleanupOrgData(projectState.organizationId!, projectState.userId);
              throw err;
            }
            // Branch-level denial: user is still in the org, just can't read THIS branch.
            // This is the demotion scenario — the user may have been a Project Admin
            // with access to a protected branch, then downgraded to Member. Try to
            // suggest an accessible alternative before throwing.
            fetchSpinner.fail(`No access to branch "${branch}" — your role does not permit reading this branch.`);
            try {
              const branches = await this.serviceClient.listBranches(projectState.projectId!);
              const candidates = branches.filter(b => !b.is_protected);
              if (candidates.length > 0) {
                const B = (s: string) => `\x1b[1m${s}\x1b[0m`;
                console.log('\nBranches you can switch to:');
                for (const b of candidates) {
                  console.log(`  ${B(b.name)}`);
                }
                const suggested = candidates[0].name;
                console.log(`\nRun ${B(`capy checkout ${suggested || ''}`)} to switch.`);
              }
            } catch (listErr) {
              this.debugError('listBranches failed during 403 recovery', listErr);
            }
            throw err;
          }
          if (status === 401) {
            fetchSpinner.fail(err.message);
            throw err;
          }
        }
        if (folderOnly) {
          fetchSpinner.fail('Could not read the latest values from Capy.');
          throw err;
        }
        fetchSpinner.fail('Cannot reach remote. Showing local changes only.');
        return { currentKeep: initialKeep, networkAvailable: false, ...noRemote };
      }
    })();

    if (folderOnly && seenSnapshot !== undefined) {
      const envMeta = this.fileManager.readEnvMeta(this.options.envPath);
      if ((envMeta.org_id && envMeta.org_id !== projectState.organizationId) || (envMeta.project_id && envMeta.project_id !== projectState.projectId) ||
          (currentKeep && (currentKeep.org_id !== projectState.organizationId || currentKeep.project_id !== projectState.projectId))) {
        throw new CapyError('The environment file and project lockfiles must belong to the same Capy project.', ERROR_CODES.INVALID_FORMAT);
      }
      const keep = currentKeep ?? await (async (): Promise<KeepFile> => {
        const project = (await this.serviceClient.listProjects()).find((p) => p.id === projectState.projectId && p.organization_id === projectState.organizationId);
        if (!project) throw new CapyError('Could not recover the project named in this environment file.', ERROR_CODES.PROJECT_NOT_FOUND);
        return { version: '3.0', org_id: project.organization_id, project_id: project.id, project_name: project.name, variables: {} };
      })();
      try {
        const outcome = await syncFolderValues({
          folder: {
            pm: this.projectManager, fileManager: this.fileManager, serviceClient: this.serviceClient,
            orgId: keep.org_id, projectId: keep.project_id, branch, userId: authResult.user_id!,
            projectKey: encryptionKey, keep, localPlaintext,
          },
          snapshot: seenSnapshot, hasEnv: existsSync(this.projectManager.getEnvPath(this.options.envPath)), envPath: this.options.envPath,
          flags: parseConflictFlags(this.options.conflictFlags ?? {}), protocol: this.protocol, dryRun: this.options.dryRun === true,
        });
        if (outcome !== 'stopped' && this.options.dryRun !== true && this.projectManager.readActiveBranch() !== branch) {
          this.projectManager.writeActiveBranch(branch);
        }
        if (outcome !== 'stopped' && this.options.quiet !== true) this.say(outcome === 'changed' ? 'This folder and Capy are in sync.' : 'Everything is up to date!');
        return outcome;
      } catch (err) {
        if (isStaleBase(err) && !retried) return this.syncProjectValues(projectState, true);
        throw err;
      }
    }

    if (networkAvailable && verifiedRemote === null) {
      throw new CapyError(
        `Cannot verify all current values in Keep for "${branch}". No values were applied.`,
        ERROR_CODES.DECRYPT_KEY_MISMATCH,
      );
    }

    // 3-way comparison
    const hasRemote = verifiedRemote !== null || Object.keys(remotePlaintext).length > 0;
    this.debug('compareSecrets inputs', {
      networkAvailable,
      hasRemote,
      pinnedKeys: Object.keys(pinned),
      localKeys: Object.keys(localHashes),
      remoteKeys: Object.keys(remoteHashes),
    });
    const { diffs, showLocal, showRemote } = compareSecrets(
      pinned,
      localHashes,
      verifiedRemote ?? remoteHashes,
      verifiedRemote !== null,
    );
    this.debug('compareSecrets result', {
      diffCount: diffs.length,
      showLocal,
      showRemote,
      diffs,
    });

    if (diffs.length === 0) {
      if (this.options.quiet !== true) {
        this.say(localMode || verifiedRemote !== null
          ? 'Everything is up to date!'
          : 'Local values match the saved baseline. Keep could not be verified.');
      }
      // Always re-encrypt local .env (a dry run changes nothing, not even that)
      if (this.options.dryRun !== true && (localMode || verifiedRemote !== null)) {
        const workingKeep = this.projectManager.readKeepFile();
        const finalKeep = verifiedRemote !== null && seenSnapshot && workingKeep
          ? baselineForSnapshot(workingKeep, seenSnapshot, branch)
          : workingKeep;
        if (finalKeep && JSON.stringify(finalKeep.variables) !== JSON.stringify(workingKeep?.variables)) {
          this.fileManager.writeKeepFile(finalKeep);
        }
        this.fileManager.writeEncryptedEnvFile(localPlaintext, encryptionKey, undefined, finalKeep, branch);
        // Nothing differs and Capy was reached: keep.lock's pins for this branch are what Capy holds, so record that
        // as the last sync. Without it a stale saved hash (from an earlier release) could never be cleared, and
        // `capy checkout` kept refusing with "unpushed changes" that `capy push` reported as up to date.
        if (verifiedRemote !== null && finalKeep) {
          const syncState = this.projectManager.readSyncState();
          const keepHash = SyncEngine.computeKeepHash(finalKeep, branch);
          if (getSyncKeepHash(syncState, branch) !== keepHash) {
            this.fileManager.writeSyncState({
              ...syncState,
              last_sync: new Date().toISOString(),
              synced_variables: Object.keys(localPlaintext),
              keep_hash: setSyncKeepHash(syncState, branch, keepHash),
            });
          }
        }
        this.installGitHooks();
      }
      return 'up-to-date';
    }
    if (!localMode && !networkAvailable) {
      throw new CapyError('Keep could not be reached. Reconnect before resolving these differences.', ERROR_CODES.NETWORK_ERROR);
    }

    // Onboarding detection: local .env is empty (or belongs to a different project)
    // and remote has values — the user has no local changes to commit or resolve.
    const isOnboarding = ((): boolean => {
      if (Object.keys(localHashes).length !== 0 || Object.keys(remotePlaintext).length === 0) return false;
      const envMeta = this.fileManager.readEnvMeta(this.options.envPath);
      return !(envMeta.org_id === projectState.organizationId && envMeta.project_id === projectState.projectId);
    })();

    // Hide local column for onboarding — it's all "-" and adds noise
    const effectiveShowLocal = isOnboarding ? false : showLocal;

    // Resolve pinned plaintext for display. Try local first (a pinned
    // variable whose local value already matches), then fetch from S3 for
    // anything that doesn't — `needsFetch` derived from the same predicate
    // rather than a `let` flipped inside the loop that built `localMatches`.
    const localMatches: Record<string, string> = Object.fromEntries(
      Object.keys(pinned)
        // Presence is `!== undefined`: '' is a valid pinned value, and a
        // falsy check forces a remote fetch on every sync for empty variables.
        .filter((variable) => localPlaintext[variable] !== undefined && hashValue(localPlaintext[variable]) === pinned[variable])
        .map((variable) => [variable, localPlaintext[variable]]),
    );
    const needsFetch = Object.keys(pinned).some(
      (variable) => !(localPlaintext[variable] !== undefined && hashValue(localPlaintext[variable]) === pinned[variable]),
    );
    const pinnedPlaintext: Record<string, string> =
      needsFetch && currentKeep && Object.keys(pinned).length > 0
        ? await (async (): Promise<Record<string, string>> => {
            try {
              const keepHash = SyncEngine.computeKeepHash(currentKeep, branch);
              const blob = localMode
                ? readSecretsLocal(projectState.organizationId!, projectState.projectId!, keepHash)
                : await fetchSecretsWithCache(
                    this.serviceClient,
                    projectState.organizationId!,
                    projectState.projectId!,
                    keepHash,
                  );
              if (!blob?.env_file) return localMatches;
              const encrypted = this.fileManager.parseEnvContent(blob.env_file);
              const fetched = Object.fromEntries(
                Object.entries(encrypted)
                  .filter(([key]) => pinned[key] && localMatches[key] === undefined)
                  .flatMap(([key, value]) => {
                    try {
                      return [[key, this.fileManager.decryptValue(value, encryptionKey)]] as const;
                    } catch (decryptErr) {
                      this.debugError(`pinned decrypt failed for ${key}`, decryptErr);
                      return [];
                    }
                  }),
              );
              return { ...localMatches, ...fetched };
            } catch (err) {
              this.debugError('pinned fetch failed', err);
              if (isProjectDeletedError(err)) throw err;
              return localMatches;
            }
          })()
        : localMatches;

    // The keep a commit starts from: the folder's, or (no keep.lock yet) a fresh one for this project.
    const keep: KeepFile = currentKeep || {
      version: '3.0',
      org_id: projectState.organizationId!,
      project_id: projectState.projectId!,
      project_name: projectState.projectName!,
      variables: {},
    };
    // Where these differences were found: what the protocol's conflict_id binds.
    const view: ConflictView = {
      project: keep.project_name,
      branch,
      serverKeepHash: (seenSnapshot === undefined ? undefined : baseHashOf(seenSnapshot, branch)) ?? '',
    };

    const DIM = '\x1b[90m';
    const RST = '\x1b[0m';

    // Answering by protocol: nobody is shown the table (the payload carries the same rows).
    if (!this.protocol) {
      console.log(`  You have unsynced environment variables (${diffs.length} difference${diffs.length !== 1 ? 's' : ''} found).\n`);

      // Display comparison table.
      this.displayComparisonTable(diffs, effectiveShowLocal, showRemote, pinned, localHashes, remoteHashes, localPlaintext, remotePlaintext, pinnedPlaintext);
      console.log(`\n  ${DIM}← → select value   ↑ ↓ move between rows   Enter confirm   q cancel${RST}\n`);
    }

    // Build menu options based on what columns are visible
    const hasPinned = Object.keys(pinned).length > 0;

    // Direction detection: compare sync-state keep_hash to current keep.lock
    const syncState = this.projectManager.readSyncState();
    const currentKeepHash = currentKeep ? SyncEngine.computeKeepHash(currentKeep, branch) : null;
    const savedHash = getSyncKeepHash(syncState, branch);
    const isBehind = savedHash != null
      && currentKeepHash != null
      && savedHash !== currentKeepHash;

    type MenuChoice = { name: string; value: string };
    const stateMenuChoices: MenuChoice[] = ((): MenuChoice[] => {
      if (isOnboarding) {
        // Onboarding: local .env is empty/foreign — only offer retrieve options
        return showRemote
          ? [
              { name: 'Retrieve all pinned values', value: 'retrieve_pinned' },
              { name: 'Retrieve all remote values', value: 'retrieve_remote' },
            ]
          : [{ name: 'Retrieve all pinned values', value: 'retrieve_pinned' }];
      }
      if (!hasPinned) {
        // State 6: No pinned values — only offer commit or skip
        return [{ name: 'Commit and push all local values', value: 'commit_local' }];
      }
      if (!hasRemote) {
        // State 5: No remote values — local vs pinned only
        return [
          { name: 'Commit and push all local values', value: 'commit_local' },
          { name: 'Individually resolve', value: 'individual' },
        ];
      }
      if (showLocal && !showRemote) {
        // State 2: Local differs from pinned, remote matches pinned
        return [
          ...(isBehind
            ? [
                // 2b: keep.lock changed via git pull → user is behind
                { name: 'Retrieve all pinned values', value: 'retrieve_pinned' },
                { name: 'Commit and push all local values', value: 'commit_local' },
              ]
            : [
                // 2a: user edited .env locally → user is ahead
                { name: 'Commit and push all local values', value: 'commit_local' },
                { name: 'Retrieve all pinned values', value: 'retrieve_pinned' },
              ]),
          { name: 'Individually resolve', value: 'individual' },
        ];
      }
      if (!showLocal && showRemote) {
        // State 3: Remote differs from pinned, local matches pinned
        return [
          { name: 'Retrieve all remote values', value: 'retrieve_remote' },
          { name: 'Retrieve all pinned values', value: 'retrieve_pinned' },
          { name: 'Individually resolve', value: 'individual' },
        ];
      }
      // State 4: Both differ
      return [
        ...(isBehind
          ? [
              // 4b: keep.lock changed + another push happened → retrieve remote first
              { name: 'Retrieve all remote values', value: 'retrieve_remote' },
              { name: 'Retrieve all pinned values', value: 'retrieve_pinned' },
              { name: 'Commit and push all local values', value: 'commit_local' },
            ]
          : [
              // 4a: user edited .env + teammate pushed
              { name: 'Commit and push all local values', value: 'commit_local' },
              { name: 'Retrieve all pinned values', value: 'retrieve_pinned' },
              { name: 'Retrieve all remote values', value: 'retrieve_remote' },
            ]),
        { name: 'Individually resolve', value: 'individual' },
      ];
    })();

    // In local-only mode there is no remote, so "push" is misleading — build
    // a new array with that one choice's label swapped, rather than mutating
    // each choice object in place.
    const menuChoices: MenuChoice[] = [...stateMenuChoices, { name: 'Continue working', value: 'skip' }].map((c) =>
      localMode && c.value === 'commit_local' ? { ...c, name: 'Commit all local values' } : c,
    );
    const protocolAction = verifiedRemote !== null && this.retrievesMissingEnvByProtocol()
      ? 'retrieve_remote'
      : PROTOCOL_ACTION;
    const { action } = this.protocol
      ? { action: protocolAction }
      : await inquirer.prompt([{
          type: 'list',
          name: 'action',
          message: 'What would you like to do?',
          choices: menuChoices,
        }]) as { action: string };

    // Apply the chosen action. An `abort`-or-`proceed` result stands in for
    // `let finalEnv` plus a bare `return` from two of its branches
    // (a failed pinned-fetch, a cancelled individual resolution).
    const finalEnvDecision = await (async (): Promise<
      | { kind: 'abort' }
      | { kind: 'proceed'; finalEnv: Record<string, string> }
    > => {
      if (action === 'retrieve_pinned') {
        // Fetch the pinned snapshot — the one displayed in the Pinned column of
        // the diff table. currentKeep is exactly what keep.lock pins (the fetch
        // never rewrites it), and the snapshot is still in S3 because env blobs
        // are content-addressed and immutable.
        if (!(currentKeep && Object.keys(pinned).length > 0)) {
          return { kind: 'proceed', finalEnv: { ...localPlaintext } };
        }
        const keepHash = SyncEngine.computeKeepHash(currentKeep, branch);
        try {
          const blob = localMode
            ? readSecretsLocal(projectState.organizationId!, projectState.projectId!, keepHash)
            : await fetchSecretsWithCache(
                this.serviceClient,
                projectState.organizationId!,
                projectState.projectId!,
                keepHash,
              );
          if (!blob?.env_file) {
            throw new CapyError(PINNED_FETCH_FAILED_MESSAGE, ERROR_CODES.SNAPSHOT_NOT_FOUND);
          }
          const encrypted = this.fileManager.parseEnvContent(blob.env_file);
          const fetchedEnv = Object.fromEntries(
            Object.entries(encrypted).flatMap(([key, value]) => {
              try {
                return [[key, this.fileManager.decryptValue(value, encryptionKey)]] as const;
              } catch (decryptErr) {
                this.debugError(`retrieve_pinned decrypt failed for ${key}`, decryptErr);
                return [];
              }
            }),
          );
          const pinnedNames = Object.keys(pinned);
          const matchesPins = pinnedNames.length === Object.keys(fetchedEnv).length &&
            pinnedNames.every((name) => Object.hasOwn(fetchedEnv, name) && hashValue(fetchedEnv[name]) === pinned[name]);
          if (!matchesPins) {
            throw new CapyError(PINNED_FETCH_FAILED_MESSAGE, ERROR_CODES.DECRYPT_KEY_MISMATCH);
          }
          return { kind: 'proceed', finalEnv: fetchedEnv };
        } catch (err) {
          this.debugError('retrieve_pinned fetch failed', err);
          throw err instanceof CapyError ? err : new CapyError(PINNED_FETCH_FAILED_MESSAGE, ERROR_CODES.SERVICE_ERROR);
        }
      }
      if (action === 'retrieve_remote') {
        return { kind: 'proceed', finalEnv: { ...remotePlaintext } };
      }
      if (action === 'commit_local') {
        return { kind: 'proceed', finalEnv: { ...localPlaintext } };
      }
      if (action === 'skip') {
        return { kind: 'abort' };
      }
      if (action === PROTOCOL_ACTION) {
        // The answers of --resolve are bare `capy`'s individual resolution; with none, the differences are reported (exit 3).
        const answers = gateConflicts(
          parseConflictFlags(this.options.conflictFlags ?? {}),
          [{ ...view, conflicts: sourceRowsOf(diffs, view) }],
          { dryRun: this.options.dryRun === true },
        );
        const answered = this.mapResolveChoicesToEnv(answers, diffs, pinned, localPlaintext, remotePlaintext, pinnedPlaintext);
        // An answer whose source has no value for that row would drop the variable (`pinned` with no pinned value, or one
        // that cannot be read here; `local` with no local value; `remote` with no remote value; the table greys these
        // out and never picks them): off a terminal that is refused before anything is written, not guessed. Only
        // `delete` deletes.
        const valueless = Object.entries(answers).filter(([name, choice]) => choice !== 'delete' && !Object.hasOwn(answered, name));
        if (valueless.length > 0) {
          throw new CapyError(
            `${valueless.map(([name, choice]) => `${name} (${choice})`).join(', ')}: that source has no value to keep, so the answer would delete the variable. Answer another source or delete.`, // COPY-FLAG
            ERROR_CODES.SECRETS_RESOLVE_INVALID,
            { names: valueless.map(([name]) => name) },
          );
        }
        return { kind: 'proceed', finalEnv: answered };
      }
      // Individual resolution.
      const resolved = await this.resolveIndividually(diffs, showLocal, showRemote, pinned, localPlaintext, remotePlaintext, pinnedPlaintext, view);
      if (!resolved) return { kind: 'abort' }; // Cancelled
      return { kind: 'proceed', finalEnv: resolved };
    })();

    if (finalEnvDecision.kind === 'abort') return 'stopped';
    const { finalEnv } = finalEnvDecision;

    // Commit + push are coupled: choosing "commit local" pushes too — except
    // in local-only mode, where there is no remote and the local writes ARE the commit.
    // The protocol's answers are committed the same way, so that the folder and Capy agree afterwards.
    if (action === 'commit_local' || action === PROTOCOL_ACTION) {
      const pushedCount = await (async (): Promise<number | 'stale'> => {
        try {
          // The shared upload (sync/commit.ts): `finalEnv` onto the latest this run read, with `base_keep_hash`.
          await commitFolder(
            {
              pm: this.projectManager,
              fileManager: this.fileManager,
              serviceClient: localMode ? undefined : this.serviceClient,
              orgId: projectState.organizationId!,
              projectId: projectState.projectId!,
              branch,
              userId: authResult.user_id!,
              projectKey: encryptionKey,
              keep,
              localPlaintext: finalEnv,
            },
            localMode || seenSnapshot === undefined ? { set: {}, remove: [] } : changesToMatch(seenSnapshot.entries, finalEnv),
            { seen: seenSnapshot },
          );
          return Object.keys(finalEnv).length;
        } catch (err) {
          // Someone saved since this run read Capy: nothing was written; the sync runs once more, from a fresh read.
          if (isStaleBase(err) && !retried) return 'stale';
          throw err;
        }
      })();
      if (pushedCount === 'stale') return this.syncProjectValues(projectState, true);
      this.say(`\n> Variables updated (${diffs.length} changes)`);
      this.say(
        localMode
          ? `\nStored ${pushedCount} change(s) locally (local-only mode).`
          : `\nPushed ${pushedCount} change(s) to Keep.`,
      );
      this.installGitHooks();
      return 'changed';
    }

    // Retrieving (pinned or remote values) or resolving row by row only moves this folder:
    // keep.lock's pins and `.env` follow the chosen values, and nothing is pushed.
    const finalKeep = action === 'retrieve_remote' && verifiedRemote !== null && seenSnapshot
      ? baselineForSnapshot(keep, seenSnapshot, branch)
      : keepForEnv(keep, branch, finalEnv);
    this.fileManager.writeKeepFile(finalKeep);

    // Build the encrypted env blob (the local cache).
    const { deriveResourceId } = await import('../crypto/resourceId');
    const { Encryptor } = await import('../crypto/encryptor');
    const envBlob = envBlobOf(
      Object.fromEntries(
        Object.entries(finalEnv).map(([k, v]) => [k, `capy:${deriveResourceId(branch, k)}:${Encryptor.encrypt(v, encryptionKey)}`]),
      ),
    );
    writeKeepCache(projectState.organizationId!, projectState.projectId!, SyncEngine.computeKeepHash(finalKeep, branch), envBlob);

    // Encrypt and write .env
    this.fileManager.writeEncryptedEnvFile(finalEnv, encryptionKey, undefined, finalKeep, branch);

    // Update sync state
    const existingSyncState = this.projectManager.readSyncState();
    this.fileManager.writeSyncState({
      ...withoutPendingSetup(existingSyncState),
      last_sync: new Date().toISOString(),
      synced_variables: Object.keys(finalEnv),
      user_id: authResult.user_id,
      keep_hash: setSyncKeepHash(existingSyncState, branch, SyncEngine.computeKeepHash(finalKeep, branch)),
    });

    this.say(`\n> Variables updated (${diffs.length} changes)`);

    // Install hooks on every run (idempotent)
    this.installGitHooks();
    return 'changed';
  }

  /**
   * Decrypt one `.env` value during `syncProject`'s local read — wrapped so
   * the caller can use it in a ternary rather than a `let plaintext = value`
   * reassigned inside a conditional try/catch.
   */
  private decryptLocalEnvValueForSync(key: string, value: string, encryptionKey: string): string {
    try {
      return this.fileManager.decryptValue(value, encryptionKey);
    } catch (decryptErr) {
      this.debugError(`decrypt failed for ${key}`, decryptErr);
      throw new CapyError(
        `"${key}" is encrypted with a different project's key and cannot be used in this project.`,
        ERROR_CODES.PERMISSION_DENIED,
        { variable: key }
      );
    }
  }

  private displayComparisonTable(
    diffs: DiffResult[],
    showLocal: boolean,
    showRemote: boolean,
    pinned: Record<string, string>,
    localHashes: Record<string, string>,
    remoteHashes: Record<string, string>,
    localPlaintext: Record<string, string>,
    remotePlaintext: Record<string, string>,
    pinnedPlaintext: Record<string, string> = {},
  ): void {
    const grey = (s: string) => `\x1b[90m${s}\x1b[0m`;
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
    const padCell = (s: string, width: number) => {
      const visible = stripAnsi(s).length;
      return visible >= width ? s : s + ' '.repeat(width - visible);
    };

    const pinnedSnippetFor = (variable: string): string => {
      if (!pinned[variable]) return '-';
      if (pinnedPlaintext[variable]) return formatSnippet(pinnedPlaintext[variable]);
      return '\x1b[3munresolvable\x1b[0m';
    };

    // Show pinned column if any pinned value can be resolved
    const showPinned = diffs.some(diff => pinned[diff.variable] && pinnedPlaintext[diff.variable]);

    // Build header
    const headers: string[] = [
      'Variable',
      ...(showPinned ? ['Pinned'] : []),
      ...(showLocal ? ['Local'] : []),
      ...(showRemote ? ['Remote'] : []),
    ];

    // One row's cells, in header order.
    const cellsOf = (diff: { variable: string }): string[] => [
      diff.variable,
      ...(showPinned ? [pinnedSnippetFor(diff.variable)] : []),
      ...(showLocal ? [localPlaintext[diff.variable] ? formatSnippet(localPlaintext[diff.variable]) : '-'] : []),
      ...(showRemote ? [remotePlaintext[diff.variable] ? formatSnippet(remotePlaintext[diff.variable]) : '-'] : []),
    ];

    // Calculate column widths (the widest cell of each column, header included) and add padding
    const rows = diffs.map(cellsOf);
    const colWidths = headers.map((h, i) => Math.max(h.length, ...rows.map((cols) => stripAnsi(cols[i]).length)) + 2);

    // Print header
    const headerLine = headers.map((h, i) => h.padEnd(colWidths[i])).join('');
    console.log(`  ${headerLine}`);
    console.log(`  ${'─'.repeat(colWidths.reduce((a, b) => a + b, 0))}`);

    // Print rows
    for (const cols of rows) {
      const row = cols.map((c, i) => padCell(c, colWidths[i])).join('');
      console.log(`  ${row}`);
    }
  }

  private async resolveIndividually(
    diffs: DiffResult[],
    showLocal: boolean,
    showRemote: boolean,
    pinned: Record<string, string>,
    localPlaintext: Record<string, string>,
    remotePlaintext: Record<string, string>,
    pinnedPlaintext: Record<string, string> = {},
    view: ConflictView = { project: '', branch: '', serverKeepHash: '' },
  ): Promise<Record<string, string> | null> {
    const { ResolveTable } = await import('../ui/resolveTable');
    type Row = import('../ui/resolveTable').ResolveRow;
    type ColumnKey = import('../ui/resolveTable').ColumnKey;

    // A pinned value is only usable if it resolves back to a concrete plaintext
    // (some local or remote value hashes to the pinned hash). Mirrors the
    // resolution logic below where 'pinned' is applied.
    const pinnedResolves = (variable: string): boolean => {
      const pinnedHash = pinned[variable];
      if (!pinnedHash) return false;
      return (
        (localPlaintext[variable] !== undefined && hashValue(localPlaintext[variable]) === pinnedHash) ||
        (remotePlaintext[variable] !== undefined && hashValue(remotePlaintext[variable]) === pinnedHash)
      );
    };

    // Sensible per-row default: keep the pinned (last-agreed) value when it's
    // resolvable — the safe choice for a genuine conflict — otherwise fall back
    // to a concrete value that won't drop the secret (local, then remote).
    const defaults: ColumnKey[] = diffs.map(diff => {
      if (pinnedResolves(diff.variable)) return 'pinned';
      if (showLocal && localPlaintext[diff.variable] !== undefined) return 'local';
      if (showRemote && remotePlaintext[diff.variable] !== undefined) return 'remote';
      return 'pinned';
    });

    const pinnedSnippetFor = (variable: string): string | null => {
      if (!pinned[variable]) return null;
      if (pinnedPlaintext[variable]) return formatSnippet(pinnedPlaintext[variable]);
      return '\x1b[3munresolvable\x1b[0m';
    };

    const rows: Row[] = diffs.map(diff => ({
      variable: diff.variable,
      pinned: pinnedSnippetFor(diff.variable),
        local: localPlaintext[diff.variable]
          ? formatSnippet(localPlaintext[diff.variable])
          : null,
        remote: remotePlaintext[diff.variable]
          ? formatSnippet(remotePlaintext[diff.variable])
          : null,
    }));

    const table = new ResolveTable(rows, showLocal, showRemote, defaults);
    const { choices, outcome } = await table.run();

    if (outcome === 'needs-input') {
      // A conflict is the one thing in a sync that Capy cannot answer for you:
      // both sides changed, and which one survives is a fact only the person
      // who made the changes holds. Off a TTY this used to apply the defaults
      // and carry on — a resolution written and reported as consent with
      // nobody in the room. It is the protocol's answer now (CAP-717): exit 3,
      // every row's fingerprints in the payload, so a caller can tell "I need a
      // human or a decision" apart from "this failed, retry".
      throw conflictRefusalFor(ERROR_CODES.SECRETS_CONFLICT, [{ ...view, conflicts: sourceRowsOf(diffs, view) }]);
    }

    if (outcome === 'cancelled') {
      return null;
    }

    return this.mapResolveChoicesToEnv(choices, diffs, pinned, localPlaintext, remotePlaintext, pinnedPlaintext);
  }

  /**
   * Map a per-variable resolve choice set ('pinned'|'local'|'remote'|'delete')
   * to the final plaintext env. Variables not in `diffs` (unchanged) are
   * carried over from local.
   */
  private mapResolveChoicesToEnv(
    choices: Record<string, 'pinned' | 'local' | 'remote' | 'delete'>,
    diffs: { variable: string }[],
    pinned: Record<string, string>,
    localPlaintext: Record<string, string>,
    remotePlaintext: Record<string, string>,
    pinnedPlaintext: Record<string, string> = {},
  ): Record<string, string> {
    const chosenValue = (variable: string, choice: 'pinned' | 'local' | 'remote' | 'delete'): string | undefined => {
      if (choice === 'pinned') {
        const pinnedHash = pinned[variable];
        // Prefer the resolved pinned plaintext (from the keep cache / remote
        // fetch). Without it, "pinned" could only be reconstructed when the
        // pinned value happened to equal local or remote — so in local-only
        // mode, choosing "pinned" for a locally-EDITED var matched nothing and
        // the keep.lock cleanup then silently DELETED the variable. The cache
        // holds the baseline, so consult it first.
        // `!== undefined` throughout: '' is a valid pinned value.
        if (pinnedPlaintext[variable] !== undefined) return pinnedPlaintext[variable];
        if (localPlaintext[variable] !== undefined && hashValue(localPlaintext[variable]) === pinnedHash) {
          return localPlaintext[variable];
        }
        if (remotePlaintext[variable] !== undefined && hashValue(remotePlaintext[variable]) === pinnedHash) {
          return remotePlaintext[variable];
        }
        return undefined;
      }
      if (choice === 'local') return localPlaintext[variable];
      if (choice === 'remote') return remotePlaintext[variable];
      return undefined; // 'delete' — don't add to result
    };

    const chosen: Record<string, string> = Object.fromEntries(
      Object.entries(choices).flatMap(([variable, choice]) => {
        const value = chosenValue(variable, choice);
        return value === undefined ? [] : [[variable, value] as const];
      }),
    );

    // Add unchanged variables from local
    const unchanged: Record<string, string> = Object.fromEntries(
      Object.entries(localPlaintext).filter(
        ([key]) => !(key in chosen) && !diffs.some(d => d.variable === key),
      ),
    );

    return { ...chosen, ...unchanged };
  }

  private async createNewOrganization(refreshToken: string, userId: string): Promise<Organization> {
    const { createNewOrganization } = await import('./orgCreation');
    return createNewOrganization(this.authService, this.serviceClient, refreshToken, userId);
  }
}
