import type { AuthFailureReason as ScreenAuthFailureReason } from '../ui/screens/contract';

/**
 * Marker for an env var that was provisioned by a `capy connect <provider>`
 * flow. Lives on the per-branch variable entry so different branches can
 * point at different provider accounts/modes (dev → sandbox, main → live).
 *
 * "Integration" (CAP-679) is the umbrella term for both directions below —
 * connectors and targets are its two halves, never conflated:
 *   - Connector (this type): brings a value IN (Dokploy import, Stripe,
 *     WorkOS). Lives on the entry as `connector` (singular).
 *   - Target (`KeepVariableEntry.targets`, below): pushes values OUT
 *     (`capy deploy` platforms). Intent lives in `.capy/deploy.json`; the
 *     FACTS of what was actually delivered live here, in keep.lock.
 */
export interface ConnectorMetadata {
  readonly definition_id?: string;
  readonly definition_version?: number;
  readonly definition_hash?: string;
  /** Provider name registered in connectors/registry.ts (e.g. 'stripe'). */
  provider: string;
  /** How the credential was obtained — provider-specific semantics. */
  source: string;
  /** Provider-specific mode label (e.g. 'test'/'live' for Stripe). */
  mode?: string;
  /** Provider account identifier the credential is scoped to. */
  account_id?: string;
  /** Unix seconds; set by providers whose credentials expire. */
  expires_at?: number;
  /** Unix seconds, set when the connector first wrote this var. */
  created_at: number;
  /** Unix seconds, updated on each successful rotate. */
  rotated_at?: number;
  /** `abc…xyz`-style snippet of the credential value; never the plaintext. */
  fingerprint: string;
  /** CAP-981: the service's name, on a connector discovery recorded (`source: "discovery"`), for Keep's home card. */
  label?: string;
  /** CAP-981: the service's simple-icons slug, on a connector discovery recorded, when the catalog has one. */
  logo?: string;
  /**
   * The credential's type prefix — `sk_test_`, `rk_live_` — recorded so the
   * screens can name it without the value in hand.
   *
   * `fingerprint` cannot stand in: it keeps three characters, so `sk_` and
   * `sk_test_` collapse to the same thing and a live key stops being
   * distinguishable from a test one at exactly the confirmation that exists to
   * distinguish them. Recorded at connect and refreshed at rotate; absent on
   * entries written before this field existed, which is why it is optional.
   */
  key_prefix?: string;
  /**
   * Dokploy import only: which Application the credential came from. Absent
   * for every other provider, and absent for a Compose import — see
   * `compose_id`, its sibling field for that source.
   */
  application_id?: string;
  /**
   * Dokploy import only: which Compose service the credential came from.
   * Mutually exclusive with `application_id` on the same entry — a dokploy
   * import sets exactly one of the two, matching the source it actually read.
   */
  compose_id?: string;
  /**
   * Dokploy import only: ISO8601 UTC when `capy connect dokploy` imported this
   * var. Distinct from `created_at` (unix seconds, every provider) — kept as
   * its own field so a re-import's timestamp doesn't collide with the
   * generic one other providers already rely on.
   */
  imported_at?: string;
  /**
   * Dokploy DISCOVERY import only (CAP-657 follow-up): the git branch the
   * matched Dokploy service builds from (its `branch` field), recorded as
   * information only — it is never read back to decide anything, and it is
   * NOT the Capy branch (the Dokploy ENVIRONMENT name is — see
   * `docs/dokploy-deploy-adapter.md`'s "Discovery" section).
   */
  git_branch?: string;
  /**
   * Dokploy import only (CAP-673): the compose/application's own name in
   * Dokploy — `compose.one`/`application.one`'s `name`, falling back to
   * `appName` when Dokploy only set that. Always available from the same
   * response the import already reads (no extra request); absent only when
   * Dokploy returned neither field.
   */
  service_name?: string;
  /**
   * Dokploy import only (CAP-673): the Dokploy PROJECT name the service
   * lives in. Only set when the import already had `project.all` data in
   * hand to resolve it from — a `--discover` import always does (its own
   * plan reads `project.all` up front); a plain `--application`/`--compose`
   * import never fetches `project.all` (every "only ever GETs
   * application.one/compose.one" test pins that path at exactly one
   * request), so its entries carry `service_name` only.
   */
  dokploy_project?: string;
  /**
   * Dokploy import only (CAP-673): the Dokploy ENVIRONMENT name the service
   * runs in — distinct from `git_branch` above, which is the git branch the
   * service BUILDS from, not the Dokploy environment it runs as. Same
   * availability rule as `dokploy_project`.
   */
  environment?: string;
  /** Vercel import only (CAP-696): the Vercel project's id. */
  vercel_project_id?: string;
  /** Vercel import only (CAP-696): the Vercel project's name. */
  vercel_project?: string;
  /** Vercel import only (CAP-696): the Vercel team id; absent for a personal-account project. */
  team_id?: string;
  /** Vercel import only (CAP-696): the id of the Vercel env record the value came from (`environment`, above, names the Vercel environment). */
  env_id?: string;
  /** Vercel import only (CAP-696): the integration configuration id on the env record, when Vercel set one. */
  configuration_id?: string;
}

/**
 * One `capy deploy` target's own record of delivering this variable (CAP-679).
 * Facts, not intent — the intent (which vars a target ships, its branch, its
 * adapter options) lives in `.capy/deploy.json`; this is what actually landed.
 *
 * `deployed_value_hash !== value_hash` on the entry it sits on means STALE:
 * the value changed since this target last received it.
 *
 * At most one element per (provider, target) on a given entry — a new deploy
 * to the same target REPLACES its element, never appends a duplicate.
 */
export interface TargetDelivery {
  /** Adapter id — e.g. 'dokploy'. Same vocabulary as `TargetConfig.kind`. */
  provider: string;
  /** `.capy/deploy.json` target name — same vocabulary as `TargetConfig.name`. */
  target: string;
  /** Adapter-specific handle for what was written, e.g. `{ composeId }` or `{ applicationId }`. */
  ref?: Record<string, string>;
  /**
   * sha256(value).slice(0,16) — same algorithm as `value_hash`, computed at
   * delivery time. Absent on a CAP-702 placeholder: the target is configured
   * but has never received a push, so it is always behind.
   */
  deployed_value_hash?: string;
  /** ISO8601 UTC — when this was delivered to the target's configuration (not "running"). Absent on a CAP-702 placeholder. */
  deployed_at?: string;
  /** Token deploys only (Dokploy): the deploy id `capy deploy revoke` takes. */
  deploy_id?: string;
  /**
   * `false` when this element was written by `capy deploy --no-deploy` — the
   * config landed, but the platform deploy itself never ran, so nothing is
   * actually serving this value yet. Absent (the default for every element
   * written before this field existed, and for every REAL successful deploy)
   * means "deployed" — this is deliberately additive-only: a real deploy
   * OMITS the field rather than writing `true`, so an old keep.lock with no
   * `deployed` field at all keeps meaning exactly what it always meant. The
   * next successful real deploy to the same (provider, target) clears this
   * by omitting the field on the fresh element `upsertTargetElement` writes.
   */
  deployed?: boolean;
  /**
   * Deploy ids this element's CURRENT `deploy_id` superseded, that a prior
   * write (a pending `--no-deploy`, or a config that was written but never
   * confirmed as running) may still depend on — see `targetsGate.ts`'s
   * "no untracked tokens" note. Revoked only once the REPLACEMENT has been
   * successfully delivered AND deployed (a real deploy, polled to done), at
   * which point they are dropped from this list. Never revoked for a pending
   * write or a failed deploy — those may still need the old token.
   */
  superseded_deploy_ids?: readonly string[];
}

/**
 * Why a variable has no value yet. `provider` is the import connector that could not
 * read it; `reason` is that connector's own stable skip code (e.g. `sensitive_unreadable`).
 * Both are codes, never sentences.
 */
export interface PlaceholderMarker {
  provider: string;
  reason: string;
}

/** v3 keep.lock variable entry — per-branch value hashes */
export interface KeepVariableEntry {
  resource_id: string;
  branch?: string;
  value_hash: string;
  /**
   * ISO8601 UTC — when this branch's value last changed. Server-assigned on
   * push (the server diffs value_hash against its stored copy and discards
   * anything the client sends); the CLI only ever passes it through.
   * Excluded from computeKeepHash. Absent = unknown (predates tracking, or
   * local-only project).
   */
  changed_at?: string;
  /** Set when this variable was provisioned by `capy connect <provider>`. */
  connector?: ConnectorMetadata;
  /**
   * Set when the name exists on this branch but has NO value yet: the source it was
   * imported from would not give the value back. `value_hash` is '' and the blob holds
   * no line for it. A real value written for this branch removes the field.
   * See `core/placeholder.ts`.
   */
  placeholder?: PlaceholderMarker;
  /**
   * Every `capy deploy` target this variable has been delivered to (CAP-679).
   * Optional and additive — absent on every entry written before this field
   * existed. See `TargetDelivery`'s own doc for the one-per-(provider,target)
   * rule and what "stale" means.
   */
  targets?: ReadonlyArray<TargetDelivery>;
}

export interface KeepFile {
  version: string;
  /**
   * Count of forced redeploys. Absent until `capy deploy --force` sets it.
   *
   * Exists so a forced redeploy can produce a real keep.lock diff — and so it
   * stops doing that by bumping `changed_at`, which meant "this value last
   * changed at T" about values that had not changed. Excluded from
   * `computeKeepHash` like every other file-level field, so it cannot perturb
   * client/server hash agreement.
   */
  deploy_revision?: number;
  org_id: string;
  project_id: string;
  project_name: string;
  variables: Record<string, KeepVariableEntry[]>;
}


export interface EnvVariable {
  name: string;
  value: string;
  source: 'local' | 'remote' | 'both';
  encrypted: boolean;
}

export interface ProjectState {
  initialized: boolean;
  hasKeepFile: boolean;
  hasEnvFile: boolean;
  projectName?: string;
  organizationId?: string;
  projectId?: string;
  /** Best-effort derived branch; null when no local signal exists (see ProjectManager.deriveActiveBranch). */
  activeBranch: string | null;
  userId?: string;
}

export interface Branch {
  id: string;
  name: string;
  project_id: string;
  is_protected: boolean;
  created_at?: string;
}

export interface SyncResult {
  success: boolean;
  pushed: string[];
  pulled: string[];
  conflicts: string[];
  errors: string[];
  totalVariables: number;
}

export interface ChangeSet {
  newLocal: EnvVariable[];
  newRemote: EnvVariable[];
  conflicts: ConflictVariable[];
  unchanged: EnvVariable[];
  deleted: EnvVariable[]; // Variables marked as capy:deleted on remote
  deletedLocal: EnvVariable[]; // Variables deleted locally (in sync state but not in local .env)
}

/**
 * Agent-mode setup of a new project, from the moment the folder is linked to the project until the last step is done.
 * Only a run that finds this (and finds it agrees with keep.lock and with the flags it was given) resumes a setup.
 */
export interface PendingSetup {
  readonly org_id: string;
  readonly project_id: string;
  readonly branch: string;
  readonly protected: boolean;
}

export interface SyncState {
  last_sync: string;
  synced_variables: string[];
  user_id?: string;
  org_id?: string;
  keep_hash?: string | Record<string, string>;
  /** CAP-976: per branch, the sha256 of the `.capy/deploy.json` last sent to Capy (`null` hashed as the empty string). */
  deploy_config_hash?: Record<string, string>;
  /** Present only while an agent-mode setup is unfinished. Absent from every state file written before it existed. */
  pending_setup?: PendingSetup;
}

/** Read the keep_hash for a specific branch from sync-state (backwards compat with old string format). */
export function getSyncKeepHash(syncState: SyncState | null | undefined, branch: string): string | undefined {
  if (!syncState?.keep_hash) return undefined;
  if (typeof syncState.keep_hash === 'string') return syncState.keep_hash;
  return syncState.keep_hash[branch];
}

/** Build an updated keep_hash record with the given branch's hash set. */
export function setSyncKeepHash(
  syncState: SyncState | null | undefined,
  branch: string,
  hash: string,
): Record<string, string> {
  const existing =
    syncState?.keep_hash && typeof syncState.keep_hash === 'object'
      ? syncState.keep_hash
      : {};
  return { ...existing, [branch]: hash };
}

export interface ConflictVariable {
  name: string;
  localValue: string;
  remoteValue: string;
  isNew?: boolean; // True if local value has a different resource_id than remote
}

export interface UserDecisions {
  pushVariables: string[];
  pullVariables: string[];
  keepLocal: string[];
  keepRemote: string[];
  deleteLocal: string[]; // Variables to delete from local .env
  deleteRemote: string[]; // Variables to delete from remote (push deletion)
}

export interface Organization {
  id: string;
  workos_org_id: string;
  name: string;
}

/**
 * Why a silent authentication attempt failed, as a code rather than a
 * sentence. `error` on `AuthResult` is for display; this is what callers
 * branch on when they need to pick a recovery — notably, only some of these
 * are fixed by signing in again. `no_session` means nothing was cached to
 * refresh in the first place; the rest come from `RefreshFailureReason`.
 */
export type SilentAuthFailureCode =
  | 'session_ended'
  | 'org_not_found'
  | 'server_error'
  | 'network'
  | 'no_session';

/**
 * The same vocabulary crosses the wire to the browser screens as
 * `AuthFailureReason`, where it decides whether the page draws a sign-in
 * button — so a member added on one side and not the other would render the
 * wrong recovery rather than fail. The two declarations sit either side of a
 * package boundary and cannot share a definition; this pair of assignments is
 * what stops them drifting, and it fails at `tsc`, not at runtime.
 */
type AssertNever<T extends never> = T;
export type SilentAuthCodeMatchesScreenContract = [
  AssertNever<Exclude<SilentAuthFailureCode, ScreenAuthFailureReason>>,
  AssertNever<Exclude<ScreenAuthFailureReason, SilentAuthFailureCode>>,
];

export interface AuthResult {
  success: boolean;
  organization_id?: string;
  organization_name?: string;
  user_id?: string;
  user_email?: string;
  user_first_name?: string | null;
  user_last_name?: string | null;
  organizations?: Organization[];
  error?: string;
  /** Machine-readable companion to `error`. Branch on this, never on `error`. */
  error_code?: SilentAuthFailureCode;
  /** WorkOS refresh token for use with createOrganization when org selection is pending */
  _refresh_token?: string;
  /** How the token was obtained: 'cached', 'refreshed', or 'oauth' */
  _auth_method?: 'cached' | 'refreshed' | 'oauth';
}

export interface DecryptResponse {
  /** Whether the server supplied an environment blob or explicitly confirmed it is empty. */
  snapshot_complete?: boolean;
  env_content: string;
  decrypt_key: string;
  expires_at: string;
  keep_hash?: string;
  latest_keep_hash?: string;
  /**
   * The latest keep.json from the server. Only present when the request omitted
   * keep_hash (i.e. asked for "give me latest"). The client uses this to self-heal
   * a stale local keep.lock and to bootstrap a fresh checkout.
   */
  keep_file?: string;
}

export interface OrgKeyFile {
  version: string;
  org_id: string;
  encrypted_master_key: string;
  wrapping_method: 'auth_token' | 'service_cosign' | 'local_root';
  created_at: string;
}

export interface ServiceToken {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  organization_id: string;
  user_id: string;
  user_email?: string;
  user_first_name?: string | null;
  user_last_name?: string | null;
  organizations?: Organization[];
}

export interface OrgSession {
  access_token: string;
  expires_at: number;
}

export interface SessionStore {
  version: 2;
  user_id: string;
  user_email?: string;
  user_first_name?: string | null;
  user_last_name?: string | null;
  refresh_token: string;
  organizations: Organization[];
  sessions: Record<string, OrgSession>;
}

/**
 * The answers bare `capy` takes as flags when this folder is not a project yet. Each one, when given, answers its
 * prompt (terminal) or its question (agent mode), so that question is not asked.
 */
export interface SetupAnswers {
  /** `--org`: an organization id or name. */
  readonly org?: string;
  /** `--project`: an existing project's id or name, or `new`. */
  readonly project?: string;
  /** `--name`: the name of a new project. */
  readonly name?: string;
  /** `--branch`: the first branch. */
  readonly branch?: string;
  /** `--protected` / `--no-protected` as typed, as `yes` or `no`; anything else is refused with BRANCH_PROTECTION_INVALID. */
  readonly protectedAnswer?: string;
  /** `--folder` as typed: the folder to set up. Absent: the agent is asked which folder, as the terminal asks. */
  readonly folder?: string;
  /** `--share-setup` / `--no-share-setup` as typed, as `yes` or `no`; anything else is refused with SHARE_SETUP_INVALID. */
  readonly shareAnswer?: string;
  /** `--encrypt-env` / `--no-encrypt-env` as typed, as `yes` or `no`: the terminal's "Encrypt these N secrets and push…?". */
  readonly encryptAnswer?: string;
  /** `--choice` as typed (CAP-936): existing, new, import or skip. Anything else is refused with SETUP_CHOICE_INVALID. */
  readonly choice?: string;
  /** `--discover` / `--no-discover` as typed, as `yes` or `no`: the Set up step's "Discover application services". */
  readonly discoverAnswer?: string;
  /** `--deployments` / `--no-deployments` as typed, as `yes` or `no`: the Set up step's "Manage where your secrets go". */
  readonly deploymentsAnswer?: string;
  /** `--pr` / `--no-pr` as typed, as `yes` or `no` (CAP-954): whether a shared setup opens a pull request. No: "Commit without a pull request". */
  readonly prAnswer?: string;
  /** `--run-scripts` / `--no-run-scripts` as typed, as `yes` or `no` (CAP-960): the Set up step's "Encrypt your local secrets". */
  readonly runScriptsAnswer?: string;
  /** Discover's "Setup Capy in Folder" in a Keep conversation (`yes`): create the project from this folder. Never a flag. */
  readonly manageAnswer?: string;
}

export interface SetupOptions extends SetupAnswers {
  /** `--json` (or `--non-tty`, which means the same). */
  readonly json: boolean;
  /** `--non-tty`: treat stdin as not a terminal. */
  readonly nonTty: boolean;
  /** Nobody can answer a prompt: `--json`, `--non-tty`, or stdin that is not a terminal. Setup then never prompts and answers in JSON. */
  readonly agentMode: boolean;
}

export interface CliOptions {
  envPath?: string;
  verbose?: boolean;
  force?: boolean;
  dryRun?: boolean;
  /** `--resolve` / `--conflict` as typed (CAP-717): off a terminal they answer the differences between the folder and Capy. */
  conflictFlags?: { readonly resolve?: readonly string[]; readonly conflict?: string };
  /**
   * Nobody can answer the menu (off a terminal, `--json`, or given `--resolve`): the differences are reported with a
   * `conflict_id` and `conflictFlags` answer them. Prose goes to stderr. Absent: the menu, as at a terminal.
   */
  protocol?: boolean;
  /** Say nothing while the folder and Capy agree (spinners, "Everything is up to date!"): stdout and stderr belong to the command that ran this first. */
  quiet?: boolean;
  /** Never the browser sign-in: a command that runs the sync as its first step and has no one to sign in is told why instead. */
  silentAuthOnly?: boolean;
  /** What bare `capy` was told about setting up a folder that is not a project yet (`core/bareSetupFlags.ts`). Absent: no flags, a terminal. */
  setup?: SetupOptions;
  /**
   * Bare `capy` as a command's first step (sync/gate.ts), not typed by a person: what to do when `.capy/branch` and the
   * `.env` header name different, real branches (an interrupted checkout). Absent (a person ran `capy`): stop with the
   * recovery message, exit 1. `follow-env-header`: the header outranks `.capy/branch`, so compare against the header's
   * branch and leave `.capy/branch` for the command to settle (this is what lets `capy checkout <branch>` recover).
   * `throw`: a coded `BRANCH_STATE_INCONSISTENT` error, for a folder other than the working directory, so one folder's
   * state ends only that folder's sync.
   */
  onBranchMismatch?: 'follow-env-header' | 'throw';
  /**
   * The branch the command that runs this first is about to switch to (`capy checkout <branch>`). Only a folder with no
   * explicit record of a branch (no `.env` file, no `.capy/branch`) uses it, and only when that branch exists on the
   * server: it answers "which branch" before auto-selection and the picker. What is merely inferred (a sole pinned or
   * synced branch) does not count. Any other folder resolves its branch as before.
   */
  branchHint?: string;
}

export interface ProjectInitResult {
  org_id: string;
  project_id: string;
  project_name: string;
  created: boolean;
}

export interface PushResult {
  success: boolean;
  variables: Record<string, {
    resource_id: string;
    value_hash?: string;
  }>;
}

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface CliConfig {
  apiUrl: string;
  authTimeout: number;
  logLevel: LogLevel;
}

export class CapyError extends Error {
  constructor(
    message: string,
    public code: string,
    public details?: any
  ) {
    super(message);
    this.name = 'CapyError';
  }
}

// NOTE: duplicated verbatim in service/src/errorCodes.ts "for now" — keep in
// sync until cli (a submodule) and @capy/service share a module. Per cardinal
// Rule 4, control flow keys off these codes, never off message text.
export const ERROR_CODES = {
  AUTH_FAILED: 'AUTH_FAILED',
  NOT_SIGNED_IN: 'NOT_SIGNED_IN',
  NO_ENV_FILE: 'NO_ENV_FILE',
  NO_KEEP_FILE: 'NO_KEEP_FILE',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  // A tracked .gitignore that git keeps off disk (sparse checkout) cannot be brought into the checkout.
  GITIGNORE_NOT_IN_CHECKOUT: 'GITIGNORE_NOT_IN_CHECKOUT',
  MEMBERSHIP_REVOKED: 'MEMBERSHIP_REVOKED',
  NETWORK_ERROR: 'NETWORK_ERROR',
  ENCRYPTION_ERROR: 'ENCRYPTION_ERROR',
  // AES-GCM auth-tag failure: wrong decryption key for this ciphertext.
  DECRYPT_KEY_MISMATCH: 'DECRYPT_KEY_MISMATCH',
  INVALID_FORMAT: 'INVALID_FORMAT',
  /** `capy help <command>` with a command this CLI does not have. */
  COMMAND_NOT_FOUND: 'COMMAND_NOT_FOUND',
  /** CAP-971: `capy summary --findings` got findings it can't use; the message says what to fix. */
  DISCOVERY_FINDINGS_INVALID: 'DISCOVERY_FINDINGS_INVALID',
  CONFLICT_RESOLUTION: 'CONFLICT_RESOLUTION',
  SERVICE_ERROR: 'SERVICE_ERROR',
  /** CAP-980: the push went through but Capy could not store `.capy/deploy.json`; the next `capy` sends it again. */
  DEPLOY_CONFIG_NOT_STORED: 'DEPLOY_CONFIG_NOT_STORED',
  /** CAP-980: another push stored this branch's deploy.json first; the next `capy` sends it again. */
  DEPLOY_CONFIG_CONFLICT: 'DEPLOY_CONFIG_CONFLICT',
  /** CAP-980: part of the folder (the .env names, the scan, the kept findings) could not be read; the summary may miss services. */
  SCAN_INCOMPLETE: 'SCAN_INCOMPLETE',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  // not-found family — replaces server-prose string matching in serviceClient
  PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
  BRANCH_NOT_FOUND: 'BRANCH_NOT_FOUND',
  /** `capy branch -D` named the branch the folder is on. Exit 1. */
  CANNOT_DELETE_CURRENT_BRANCH: 'CANNOT_DELETE_CURRENT_BRANCH',
  // No .env header, no .capy/branch, and no unambiguous local fallback.
  NO_ACTIVE_BRANCH: 'NO_ACTIVE_BRANCH',
  // `capy checkout` refused: .env differs from what keep.lock pins for the current branch.
  UNCOMMITTED_CHANGES: 'UNCOMMITTED_CHANGES',
  // `capy checkout` refused: keep.lock differs from the last sync for the current branch.
  UNPUSHED_CHANGES: 'UNPUSHED_CHANGES',
  // .capy/branch and the .env header name different, real branches (an interrupted checkout) and the run cannot follow either.
  BRANCH_STATE_INCONSISTENT: 'BRANCH_STATE_INCONSISTENT',
  SNAPSHOT_NOT_FOUND: 'SNAPSHOT_NOT_FOUND',
  NO_SECRETS: 'NO_SECRETS',
  DEPLOY_TOKEN_NOT_FOUND: 'DEPLOY_TOKEN_NOT_FOUND',
  // The service refused a `credential_generation` that is neither `deploy_key` nor `project_key` (HTTP 400).
  INVALID_CREDENTIAL_GENERATION: 'INVALID_CREDENTIAL_GENERATION',
  ORG_NOT_FOUND: 'ORG_NOT_FOUND',
  LOCAL_KEY_BACKEND_ERROR: 'LOCAL_KEY_BACKEND_ERROR',
  // Local-state refusals: the command cannot start because this directory,
  // this branch or this build does not hold what it needs. Nothing has been
  // asked of the service yet, so none of these is a SERVICE_ERROR.
  /** The branch has no connector-managed credentials, so there is nothing to rotate. */
  NO_MANAGED_KEYS: 'NO_MANAGED_KEYS',
  /** The branch has no variables at all yet. */
  NO_VARIABLES: 'NO_VARIABLES',
  /** The named variable is not in the environment on this branch. */
  VARIABLE_NOT_FOUND: 'VARIABLE_NOT_FOUND',
  /** No connector integrations are registered in this build. */
  NO_CONNECTORS: 'NO_CONNECTORS',
  /** `capy-dev` reached a live-mode credential. Dev never touches live. */
  DEV_LIVE_FIREWALL: 'DEV_LIVE_FIREWALL',
  // --- Org system store (CAP-664) ---
  /** Caller's live org role is not owner/admin. Mirrors the server's 403 `code`. */
  SYSTEM_STORE_ADMIN_ONLY: 'SYSTEM_STORE_ADMIN_ONLY',
  /** Entry name doesn't match `^_CONNECTOR_[A-Z0-9]+_[A-Z0-9_]+$`. */
  SYSTEM_STORE_BAD_NAME: 'SYSTEM_STORE_BAD_NAME',
  /** `capy system set/rm` needs a human (hidden prompt / confirmation) and there is no TTY. For `rm` in agent mode the refusal carries a `confirm` elicitation. Exit 3. */
  SYSTEM_STORE_NEEDS_TTY: 'SYSTEM_STORE_NEEDS_TTY',
  /** `_system` is reserved for the org's system store and can't be used as a project name. */
  PROJECT_NAME_RESERVED: 'PROJECT_NAME_RESERVED',
  /** The human declined a confirmation prompt (e.g. `capy system rm`'s default-no). Not an error — a choice. */
  CANCELLED: 'CANCELLED',
  /**
   * `capy rotate` refused on a var whose connector is import-only (e.g.
   * `dokploy`) — there is nothing to rotate through a one-time import.
   */
  ROTATE_NOT_SUPPORTED_IMPORTED: 'ROTATE_NOT_SUPPORTED_IMPORTED',
  /** `capy rotate` with no variable and nobody at a terminal to pick one (spec 3l: a form). */
  ROTATE_VARIABLE_REQUIRED: 'ROTATE_VARIABLE_REQUIRED',
  /** `capy rotate VAR` for an unmanaged variable, several integrations, no `--provider`, nobody to pick (spec 3l: a form). */
  ROTATE_PROVIDER_REQUIRED: 'ROTATE_PROVIDER_REQUIRED',
  /** `capy invite` for a role that needs project access, none given or to fall back on, nobody to pick (spec 3l: a form). */
  INVITE_PROJECT_REQUIRED: 'INVITE_PROJECT_REQUIRED',
  /** `capy connect stripe` with several accounts, no `--account`, nobody to pick (spec 3l: a form). */
  STRIPE_ACCOUNT_REQUIRED: 'STRIPE_ACCOUNT_REQUIRED',
  /** `capy connect stripe|workos`: which variable holds the key is ambiguous, no `--var`, nobody to pick (spec 3l: a form). */
  CONNECTOR_VAR_REQUIRED: 'CONNECTOR_VAR_REQUIRED',
  // --- Deploy targets (CAP-679) ---
  /**
   * A Dokploy Compose service has `createEnvFile: false` — writing Capy's
   * block into `env` would never reach a container reading `env_file: .env`.
   */
  DOKPLOY_ENV_FILE_DISABLED: 'DOKPLOY_ENV_FILE_DISABLED',
  /**
   * `capy deploy <target>` refused: the active `.env` branch (what deploy is
   * about to read) differs from the saved target's own branch (what the
   * result would be filed under). Also the code any keep.lock-writing
   * follow-up (`recordDeployTargets`, `deploy targets-remove`) refuses on —
   * see `DEPLOY_BRANCH_UNKNOWN` for its sibling: this code always means the
   * active branch IS known, just wrong.
   */
  DEPLOY_BRANCH_MISMATCH: 'DEPLOY_BRANCH_MISMATCH',
  /**
   * Same refusal family as `DEPLOY_BRANCH_MISMATCH`, for when the active
   * branch cannot be determined at all (no `.env` header, no `.capy/branch`,
   * no unambiguous fallback) — never guessed, never silently skipped when a
   * write is about to key off it.
   */
  DEPLOY_BRANCH_UNKNOWN: 'DEPLOY_BRANCH_UNKNOWN',
  // --- Agent onboarding (CAP-681) ---
  /** `capy agents` (write or `--remove`) has nobody to confirm with and no `--yes`. Under `--json` the refusal carries a `confirm` elicitation. Exit 3. */
  AGENTS_SETUP_NEEDS_TTY: 'AGENTS_SETUP_NEEDS_TTY',
  /** Joining a project that has no branch yet, as someone who is not a project admin and so cannot create its first one. */
  FIRST_BRANCH_NEEDS_ADMIN: 'FIRST_BRANCH_NEEDS_ADMIN',
  /**
   * AGENTS.md or CLAUDE.md has exactly one of the `capy:agents:begin`/`end`
   * markers, or more than one of either — the file was hand-edited into a
   * state the idempotent replace can't safely resolve. Refused rather than
   * guessed at, so no byte outside the markers is ever put at risk.
   */
  AGENTS_BLOCK_MALFORMED: 'AGENTS_BLOCK_MALFORMED',
  /**
   * AGENTS.md or CLAUDE.md resolves (via a symlink) to a path outside the
   * repo root — refused before any read or write through it, so `capy
   * agents` can never be tricked into touching a file elsewhere on disk.
   */
  AGENTS_FILE_OUTSIDE_REPO: 'AGENTS_FILE_OUTSIDE_REPO',
  // --- Deploy follow-ups (CAP-679 continued) ---
  /**
   * Deploy needs the Dokploy API key: `_TARGET_DOKPLOY_API_KEY` is absent,
   * `_CONNECTOR_DOKPLOY_API_KEY` already holds one, and there is no TTY to
   * ask whether to reuse it or set a dedicated one.
   */
  DOKPLOY_TARGET_KEY_MISSING: 'DOKPLOY_TARGET_KEY_MISSING',
  /**
   * `capy connect dokploy` needs the Dokploy API key: `_CONNECTOR_DOKPLOY_API_KEY`
   * is absent, `_TARGET_DOKPLOY_API_KEY` already holds one, and there is no
   * TTY to ask whether to reuse it or set a dedicated one.
   */
  DOKPLOY_CONNECTOR_KEY_MISSING: 'DOKPLOY_CONNECTOR_KEY_MISSING',
  /** A system-store reference (`capy-ref:1:<name>`) points at a name with no entry. */
  SYSTEM_STORE_REFERENCE_MISSING: 'SYSTEM_STORE_REFERENCE_MISSING',
  /** A system-store reference points at another reference — chains are refused, never followed. */
  SYSTEM_STORE_REFERENCE_CHAIN: 'SYSTEM_STORE_REFERENCE_CHAIN',
  /** A stored key has no saved address yet, and nobody could be asked whether the given one is right. The key was not used. */
  SYSTEM_STORE_ADDRESS_MISSING: 'SYSTEM_STORE_ADDRESS_MISSING',
  /** The given address isn't the one saved with the key. The key was not used. */
  SYSTEM_STORE_ADDRESS_DIFFERS: 'SYSTEM_STORE_ADDRESS_DIFFERS',
  /**
   * A `composeType: 'stack'` target is below the Dokploy version that fixed
   * `env_file` quoting (see `dokploy.ts#STACK_ENV_FILE_FIX_VERSION`) — WARN,
   * never refuse.
   */
  DOKPLOY_STACK_QUOTES: 'DOKPLOY_STACK_QUOTES',
  /** Couldn't read the Dokploy instance's version to check for the stack quoting issue above — warn rather than guess either way. */
  DOKPLOY_VERSION_UNKNOWN: 'DOKPLOY_VERSION_UNKNOWN',
  /** `_SECRETS_BLOB` (the underscore runtime group) is not valid base64 after stripping one layer of surrounding quotes. */
  RUN_SECRETS_BLOB_INVALID: 'RUN_SECRETS_BLOB_INVALID',
  /** `_PROJECT_KEY` (the underscore runtime group) is not 64 hex characters after stripping one layer of surrounding quotes. */
  RUN_PROJECT_KEY_INVALID: 'RUN_PROJECT_KEY_INVALID',
  /** `_DEPLOY_KEY` (the per-deploy key) is not 64 hex characters after stripping one layer of surrounding quotes. */
  RUN_DEPLOY_KEY_INVALID: 'RUN_DEPLOY_KEY_INVALID',
  // --- Dokploy plaintext delivery (CAP-682) ---
  /**
   * A value Capy needs to deliver plaintext to Dokploy cannot be rendered as
   * a dotenv value that reads back byte-exact (e.g. it contains every quote
   * character dotenv understands, or a quoting ambiguity none of them can
   * resolve). Refused before any write — naming the VARIABLE only, never
   * the value.
   */
  DOKPLOY_VALUE_UNREPRESENTABLE: 'DOKPLOY_VALUE_UNREPRESENTABLE',
  /**
   * A value Capy needs to deliver plaintext to Dokploy contains a literal
   * `${{` — Dokploy resolves `${{project.X}}`/`${{environment.X}}`
   * template references inside `env` at deploy time itself (or refuses the
   * deploy if one doesn't resolve), so the container would never receive
   * this value byte-for-byte. Refused before any write, naming the
   * VARIABLE only, never the value.
   */
  DOKPLOY_VALUE_HAS_REFERENCE: 'DOKPLOY_VALUE_HAS_REFERENCE',
  /**
   * A single delivery refused MORE THAN ONE distinct reason across its
   * variables — some values `DOKPLOY_VALUE_UNREPRESENTABLE`, others
   * `DOKPLOY_VALUE_HAS_REFERENCE`. Neither specific code alone would
   * correctly describe every variable in the refusal, so this umbrella
   * code covers the mixed case; a refusal where every variable shares ONE
   * specific reason still carries that specific code instead (see
   * `describeDokployPlainMergeProblem`).
   */
  DOKPLOY_VALUE_INVALID: 'DOKPLOY_VALUE_INVALID',
  /** CI-mode preflight: the Dokploy Application/Compose service has auto-deploy turned off, so merging the keep.lock PR would never trigger a deploy. */
  DOKPLOY_AUTODEPLOY_OFF: 'DOKPLOY_AUTODEPLOY_OFF',
  /** CI-mode preflight: the git branch Dokploy is tracking doesn't match the deploy PR's base branch — merging it would never reach Dokploy's auto-deploy. */
  DOKPLOY_BRANCH_MISMATCH: 'DOKPLOY_BRANCH_MISMATCH',
  /** CI-mode preflight: Dokploy's configured watch paths for this service don't cover keep.lock, so merging the PR would never trigger a deploy. */
  DOKPLOY_WATCH_PATHS_EXCLUDE_KEEP: 'DOKPLOY_WATCH_PATHS_EXCLUDE_KEEP',
  // --- Deploy setup UX follow-up (CAP-657 URL input) ---
  /**
   * The `capy deploy` Dokploy setup picker was given a string that looks like
   * a URL (has a `scheme://`) but doesn't match any known Dokploy dashboard
   * service route (`.../services/compose/<id>` or `.../services/application/<id>`,
   * with or without an `environment/<id>` segment) — see
   * `dokploy.ts#parseDokployServiceUrl`. Refused and re-asked at a TTY, never
   * guessed at.
   */
  DOKPLOY_URL_INVALID: 'DOKPLOY_URL_INVALID',
  /**
   * The `capy deploy` Dokploy setup picker parsed a dashboard URL, resolved a
   * Dokploy API key, and called `compose.one`/`application.one` to confirm
   * the service exists before saving — and Dokploy returned 404. Refused and
   * re-asked at a TTY rather than saved unverified.
   */
  DOKPLOY_SERVICE_NOT_FOUND: 'DOKPLOY_SERVICE_NOT_FOUND',
  // --- Basic pairing (CAP-684, docs/basic-pair.md) ---
  /** `capy transport`: no `local.key`/`key.enc` on this machine for the project's org+user — nothing to transport. */
  TRANSPORT_NO_LOCAL_KEY: 'TRANSPORT_NO_LOCAL_KEY',
  /**
   * `capy transport` (CAP-692): this machine's `key.enc` cannot be packed
   * losslessly into the v3 wire format (wrong version/wrapping_method, a
   * user id that isn't `user_`+ULID, non-canonical base64, non-ms
   * `created_at`, or extra/reordered JSON fields — see transportPackV3.ts).
   * There is no older link format to fall back to (v3 is the only one), so
   * this refuses instead of silently shipping a broken or lossy link.
   */
  TRANSPORT_KEY_FORMAT_UNSUPPORTED: 'TRANSPORT_KEY_FORMAT_UNSUPPORTED',
  /** `capy transport`: the link expired (server `GET /transports/:id` 410 `TRANSPORT_EXPIRED`, or the local clock passed `expires_at`) while still waiting for it to be activated. */
  TRANSPORT_EXPIRED: 'TRANSPORT_EXPIRED',
  /** Keep `/transport`'s activate: the transport row is missing, already used, expired, or belongs to a different user — one code for all four, so nobody can probe which (the transport id travels in a plain link). */
  TRANSPORT_NOT_FOUND: 'TRANSPORT_NOT_FOUND',
  /** CAP-1063: co-decrypt named a device that is not this account's, in this org, under that Transport. */
  DEVICE_NOT_FOUND: 'DEVICE_NOT_FOUND',
  /** CAP-1063: this device was revoked in Keep. Its key file no longer opens and its sessions are refused; `capy pair` pairs it again. */
  DEVICE_REVOKED: 'DEVICE_REVOKED',
  /** `capy pair`'s pickup: the `device_pairings` row is missing or already used. */
  PAIRING_NOT_FOUND: 'PAIRING_NOT_FOUND',
  /** `capy pair`'s pickup: the token's user doesn't match the row's user. */
  PAIRING_WRONG_USER: 'PAIRING_WRONG_USER',
  /** `capy pair`'s pickup: Keep hasn't sealed the row yet (no `PUT /device-pairings/:user_code` yet). */
  PAIRING_NOT_READY: 'PAIRING_NOT_READY',
  /** `capy pair`: the pickup decrypted, but held zero entries for the logged-in user — run `capy transport` first. */
  PAIR_NO_KEYS: 'PAIR_NO_KEYS',
  /** `capy pair`: an entry's `local.key` already exists on this machine with a DIFFERENT value — refused unless `--force`. */
  PAIR_LOCAL_KEY_CONFLICT: 'PAIR_LOCAL_KEY_CONFLICT',
  /** `capy pair` (agent mode) start run: the grant is waiting for the human; the refusal carries a `link` elicitation. */
  PAIR_APPROVAL_PENDING: 'PAIR_APPROVAL_PENDING',
  /** `capy pair --wait`: the wait ceiling passed and the grant is still pending; the refusal carries the same `link` elicitation. */
  PAIR_STILL_WAITING: 'PAIR_STILL_WAITING',
  /** `capy pair --wait`: there is no pending pairing (never started, finished, cancelled or unreadable). Start again. */
  PAIR_NOT_PENDING: 'PAIR_NOT_PENDING',
  /** `capy --remote --wait` found a key handover waiting, or `capy pair --wait` found a sign-in: the other command finishes it. */
  PAIR_OTHER_COMMAND: 'PAIR_OTHER_COMMAND',
  /** `--remote` (or the sign-in flags `--wait`, `--code`, `--cancel`) was given with a subcommand. It only works as `capy --remote`. */
  REMOTE_FLAG_BARE_ONLY: 'REMOTE_FLAG_BARE_ONLY',
  /** Signed in, but this machine has no key for the organization (CAP-1039): bring it with `capy pair` (or redeem an invite). Not a sign-in problem. */
  ORG_KEYS_MISSING: 'ORG_KEYS_MISSING',
  /** `capy pair --wait`: the grant expired before it was approved (and could not be renewed: a grant from an earlier build). */
  PAIR_EXPIRED: 'PAIR_EXPIRED',
  /** `capy pair --wait`: the grant expired before it was approved, so the wait started a fresh one (CAP-885); the refusal carries the new `link` elicitation to show the human. */
  PAIR_LINK_RENEWED: 'PAIR_LINK_RENEWED',
  /** `capy pair --wait`: the human denied the grant. */
  PAIR_DENIED: 'PAIR_DENIED',
  /** `capy pair`: the approving account is not a member of the org (or project) this pairing is for. No session was handed over. */
  PAIR_ACCESS_DENIED: 'PAIR_ACCESS_DENIED',
  /** `capy pair --signup` inside a folder that already belongs to a Capy project. */
  PAIR_SCOPE_REQUIRED: 'PAIR_SCOPE_REQUIRED',
  /** `capy pair`: approved in Keep; the one-time code Keep shows the approver is needed before anything is installed (agent mode: the refusal carries a form with a `code` field). */
  PAIR_CODE_REQUIRED: 'PAIR_CODE_REQUIRED',
  /** `capy pair --wait --code`: the code did not match the one Keep showed; the refusal carries the form again with `attempts_left`. */
  PAIR_CODE_MISMATCH: 'PAIR_CODE_MISMATCH',
  /** `capy pair`: too many wrong codes; the pairing was dropped. Nothing was installed. Start again. */
  PAIR_CODE_FAILED: 'PAIR_CODE_FAILED',
  // --- capy remove (CAP-686) ---
  /** `capy remove NAME...`: one or more names given are not on the active branch. */
  VAR_NOT_FOUND: 'VAR_NOT_FOUND',
  /** `capy remove` needs a human (confirmation), nobody can be asked here, and `--yes` wasn't passed. The refusal carries a `confirm` elicitation. Exit 3. */
  REMOVE_NEEDS_TTY: 'REMOVE_NEEDS_TTY',
  // --- One commit path (CAP-712) ---
  /**
   * The server refused a push because the keep it was built from is no longer
   * the server's latest (HTTP 409). Mirrors the server's `code`. The commit
   * path re-reads and re-plans once; it is only seen when that fails too.
   */
  SECRETS_STALE_BASE: 'SECRETS_STALE_BASE',
  /**
   * The folder and Capy differ on a variable (or a Dokploy value was changed outside Capy) and nobody can answer:
   * off a terminal, bare `capy` reports the rows with a `conflict_id` and exits 3. Nothing was written.
   * `details.names` lists the variables (names only, never values); never auto-resolved.
   */
  SECRETS_CONFLICT: 'SECRETS_CONFLICT',
  // --- Conflicts everywhere: the non-TTY protocol (CAP-717, docs/conflict-resolution.md) ---
  /**
   * A rerun with `--conflict <id>` whose state moved since the id was issued: the old answers
   * no longer apply. Nothing was written; the fresh rows (with a new id) come back
   * with it. Exit 3.
   */
  SECRETS_CONFLICT_STALE: 'SECRETS_CONFLICT_STALE',
  /** `--resolve` is not `NAME=pinned|local|remote|delete` (or `NAME@TARGET=local|remote`), or `--conflict` is not a conflict id. Exit 1. */
  SECRETS_RESOLVE_INVALID: 'SECRETS_RESOLVE_INVALID',
  /** `--resolve` was given without `--conflict <id>`: an answer is only valid for the rows it was made against. Exit 1. */
  SECRETS_RESOLVE_NEEDS_CONFLICT: 'SECRETS_RESOLVE_NEEDS_CONFLICT',
  /**
   * `capy remove` used to refuse when other variables had unpushed local edits.
   * @deprecated Retired by CAP-712: `capy remove` only checks the names it removes. Kept defined
   * so existing callers keep compiling; nothing raises it.
   */
  REMOVE_LOCAL_DRIFT: 'REMOVE_LOCAL_DRIFT',
  // --- keep.lock PR step (capy add / edit / remove, CAP-699) ---
  // Reported as `keep_lock.error.code`: the secret change itself still succeeded.
  /** keep.lock PR step: the working directory is not inside a git repository. */
  KEEP_PR_NOT_GIT_REPO: 'KEEP_PR_NOT_GIT_REPO',
  /** keep.lock PR step: there is no `origin` remote, or it is not a github.com repository. */
  KEEP_PR_NO_GITHUB_REMOTE: 'KEEP_PR_NO_GITHUB_REMOTE',
  /** keep.lock PR step: the `gh` CLI is missing or not logged in. */
  KEEP_PR_GH_UNAVAILABLE: 'KEEP_PR_GH_UNAVAILABLE',
  /** keep.lock PR step: `--pr` had no `--pr-base` and the repo's default branch could not be resolved, or the base branch does not exist. */
  KEEP_PR_BASE_UNRESOLVED: 'KEEP_PR_BASE_UNRESOLVED',
  /** keep.lock PR step: reading the repo, its branches, the base head or the base keep.lock from GitHub failed. */
  KEEP_PR_READ_FAILED: 'KEEP_PR_READ_FAILED',
  /** keep.lock PR step: creating the blob, tree or commit on GitHub failed. */
  KEEP_PR_COMMIT_FAILED: 'KEEP_PR_COMMIT_FAILED',
  /** keep.lock PR step: creating the PR branch (git ref) on GitHub failed. */
  KEEP_PR_BRANCH_FAILED: 'KEEP_PR_BRANCH_FAILED',
  /** keep.lock PR step: opening the pull request on GitHub failed. */
  KEEP_PR_CREATE_FAILED: 'KEEP_PR_CREATE_FAILED',
  /** A keep.lock PR step: the file at the path on the PR base belongs to another project, so nothing is written for it. */
  KEEP_LOCK_PROJECT_MISMATCH: 'KEEP_LOCK_PROJECT_MISMATCH',
  /** A keep.lock write: the base branch keeps this project's keep.lock in another stored folder, so none is created at this one. */
  KEEP_LOCK_NOT_ON_BASE: 'KEEP_LOCK_NOT_ON_BASE',
  // --- CI-mode target recording (CAP-687) ---
  /**
   * A CI-mode deploy delivered successfully (its PR's keep.lock already
   * carries the target record), but folding that same record into the
   * SERVER's copy of keep.lock afterward failed — `capy secrets` may not
   * show this target until a later deploy succeeds in recording it. Never
   * fails the deploy itself: the delivery already happened.
   */
  CI_DEPLOY_TARGETS_RECORD_FAILED: 'CI_DEPLOY_TARGETS_RECORD_FAILED',
  // --- "No untracked tokens" pre-checks (CAP-687 follow-up) ---
  /**
   * Refused BEFORE minting a deploy token, delivering a direct-mode deploy,
   * or stripping+revoking `targets-remove`'s records: the local keep.lock's
   * branch entries don't match what the server has stored. Proceeding
   * anyway risks a freshly minted token (or a freshly revoked one) landing
   * nowhere in keep.lock — untracked, with no way to find it again short of
   * `capy deploy list`. Run `capy` to sync keep.lock first, then retry.
   */
  DEPLOY_STALE_KEEP: 'DEPLOY_STALE_KEEP',
  /**
   * The freshness pre-check above passed, but keep.lock drifted again
   * before the POST-delivery record could land (a race, not a bug) — a
   * deploy token was minted and IS live on the platform, but nothing in
   * keep.lock (local or server) points at it. The warning this code
   * prefixes always names the `deploy_id` — run `capy deploy revoke <id>`
   * to clean it up manually.
   */
  DEPLOY_TOKEN_UNTRACKED: 'DEPLOY_TOKEN_UNTRACKED',
  // CAP-696 Vercel import
  /** No Vercel token anywhere and no way to ask — import (`_CONNECTOR_VERCEL_TOKEN`, `--token-env`, `$VERCEL_TOKEN`) or API-mode deploy (`_TARGET_VERCEL_TOKEN`, `$VERCEL_TOKEN`). */
  VERCEL_TOKEN_MISSING: 'VERCEL_TOKEN_MISSING',
  /** `_CONNECTOR_VERCEL_TOKEN` is absent, `_TARGET_VERCEL_TOKEN` holds a token, and there is no TTY to ask which to use. */
  VERCEL_CONNECTOR_KEY_MISSING: 'VERCEL_CONNECTOR_KEY_MISSING',
  /** Vercel answered 401 to the token: it is invalid or expired. */
  VERCEL_AUTH_FAILED: 'VERCEL_AUTH_FAILED',
  /** Any other failed or unreadable Vercel response. */
  VERCEL_API_ERROR: 'VERCEL_API_ERROR',
  /** Vercel kept answering 429 after the bounded retries, or asked for a wait longer than the cap. */
  VERCEL_RATE_LIMITED: 'VERCEL_RATE_LIMITED',
  /** The token sees several teams and no `--team` was given, and this run cannot ask. */
  VERCEL_TEAM_REQUIRED: 'VERCEL_TEAM_REQUIRED',
  /** `--team` matched none of the teams the token sees. */
  VERCEL_TEAM_NOT_FOUND: 'VERCEL_TEAM_NOT_FOUND',
  /** Single import with no `--project`, and this run cannot ask. */
  VERCEL_PROJECT_REQUIRED: 'VERCEL_PROJECT_REQUIRED',
  /** `--project` names no project Vercel can see. */
  VERCEL_PROJECT_NOT_FOUND: 'VERCEL_PROJECT_NOT_FOUND',
  /** Single import: the current Capy branch is not a Vercel environment of the project, and no `--environment` was given. */
  VERCEL_ENVIRONMENT_REQUIRED: 'VERCEL_ENVIRONMENT_REQUIRED',
  /** `--environment` names no environment of the project (single import), or none the plan has (discover). */
  VERCEL_ENVIRONMENT_NOT_FOUND: 'VERCEL_ENVIRONMENT_NOT_FOUND',
  /** A real write needs a yes (`--yes`) and this run cannot ask. The refusal carries a `confirm` elicitation. Exit 3. */
  VERCEL_CONFIRMATION_REQUIRED: 'VERCEL_CONFIRMATION_REQUIRED',
  /** Several Vercel projects map to the same repo, folder and branch, and this run cannot ask which wins. */
  VERCEL_MAPPING_COLLISION: 'VERCEL_MAPPING_COLLISION',
  /** `capy connect vercel --discover --import-environment`: the same environment is named more than once. Nothing was changed. */
  VERCEL_ENVIRONMENT_DUPLICATE: 'VERCEL_ENVIRONMENT_DUPLICATE',
  /** `capy connect vercel --discover --import-environment`: two environments are mapped to the same Capy branch. Nothing was changed. */
  VERCEL_BRANCH_DUPLICATE: 'VERCEL_BRANCH_DUPLICATE',
  /** `--import-environment` was used without `--discover`, or together with `--environment`. Nothing was changed. */
  VERCEL_IMPORT_ENVIRONMENT_NOT_APPLICABLE: 'VERCEL_IMPORT_ENVIRONMENT_NOT_APPLICABLE',
  // CAP-696 Vercel target (codes not already above)
  /** `_TARGET_VERCEL_TOKEN` is absent but `_CONNECTOR_VERCEL_TOKEN` holds one, and there is no TTY to choose. */
  VERCEL_TARGET_KEY_MISSING: 'VERCEL_TARGET_KEY_MISSING',
  /** Vercel answered 401: the token is not valid. */
  VERCEL_TOKEN_REJECTED: 'VERCEL_TOKEN_REJECTED',
  /** Vercel answered 403: the token is valid but cannot access what was asked for (the team list, a project, or a project's environment variables). */
  VERCEL_NO_ACCESS: 'VERCEL_NO_ACCESS',
  /** The request never got an answer from Vercel. */
  VERCEL_NETWORK_ERROR: 'VERCEL_NETWORK_ERROR',
  /** After writing, the value Vercel holds hashes differently from the one sent. */
  VERCEL_VERIFY_MISMATCH: 'VERCEL_VERIFY_MISMATCH',
  /** The API-mode target's options are incomplete or malformed. */
  VERCEL_OPTIONS_INVALID: 'VERCEL_OPTIONS_INVALID',
  /** A shared record had this environment removed, but creating its replacement failed and the removal could not be undone. */
  VERCEL_SPLIT_NOT_RESTORED: 'VERCEL_SPLIT_NOT_RESTORED',
  /** `capy deploy`'s setup was given something that is neither a Vercel dashboard link for a project nor a project name. */
  VERCEL_URL_INVALID: 'VERCEL_URL_INVALID',
  /**
   * A deploy would replace a value Vercel holds as sensitive (Capy cannot read it, so cannot tell whether it differs) for the first time
   * for this target, and it was not confirmed: no terminal to ask on, and no `--replace-sensitive`; or the answer was no. Nothing was written.
   */
  VERCEL_SENSITIVE_REPLACE_UNCONFIRMED: 'VERCEL_SENSITIVE_REPLACE_UNCONFIRMED',
  // `capy deploy vercel --discover`
  /** A Vercel project has no GitHub link, so no repo can be matched; it is skipped (a notice). */
  VERCEL_PROJECT_NOT_GITHUB: 'VERCEL_PROJECT_NOT_GITHUB',
  /** Vercel said a project's env list has another page that this client cannot ask for; the names read may be incomplete (a notice). */
  VERCEL_ENV_LIST_TRUNCATED: 'VERCEL_ENV_LIST_TRUNCATED',
  /** Vercel's recent preview deployments of a project could not be read (the call failed, or the token cannot see them); that project's preview branch is judged without them (a notice). Discovery goes on. */
  VERCEL_PREVIEW_DEPLOYMENTS_UNAVAILABLE: 'VERCEL_PREVIEW_DEPLOYMENTS_UNAVAILABLE',
  // --- Import connectors ---
  /** `capy connect vercel`: Vercel will not return this name's value, and Capy already has one. The Capy value was left untouched (reported, not an error). */
  CAPY_VALUE_KEPT: 'CAPY_VALUE_KEPT',
  // --- Connector discovery, any provider (`capy connect <provider> --discover`) ---
  // One per step a folder's run can stop on. Every provider but Dokploy reports these;
  // Dokploy keeps its own `DOKPLOY_*` spellings of the same steps.
  /** An option was given to a connector that does not take it (for example `--import-environment` with a provider that cannot choose environments). Nothing was changed. */
  CONNECTOR_OPTION_NOT_APPLICABLE: 'CONNECTOR_OPTION_NOT_APPLICABLE',
  /** The folder's upload failed for a reason other than a stale base. That folder's run stopped; the other folders still ran. */
  CONNECTOR_PUSH_FAILED: 'CONNECTOR_PUSH_FAILED',
  /** Non-interactive run without `--yes`: the folder has no keep.lock, and a person has to initialize it. */
  CONNECTOR_FOLDER_NOT_INITIALIZED: 'CONNECTOR_FOLDER_NOT_INITIALIZED',
  /** The org's project list could not be read, so a new project is not offered blind. */
  CONNECTOR_PROJECT_LOOKUP_FAILED: 'CONNECTOR_PROJECT_LOOKUP_FAILED',
  /** Non-interactive `--yes`: a project with the default name already exists (in the org, or created earlier in the same run). */
  CONNECTOR_PROJECT_NAME_EXISTS: 'CONNECTOR_PROJECT_NAME_EXISTS',
  /** The picked project is not in this org. */
  CONNECTOR_PROJECT_NOT_FOUND: 'CONNECTOR_PROJECT_NOT_FOUND',
  /** Creating or bootstrapping the folder's project failed. */
  CONNECTOR_INIT_FAILED: 'CONNECTOR_INIT_FAILED',
  /** The new project's name is over the length limit. Nothing was created. */
  CONNECTOR_PROJECT_NAME_TOO_LONG: 'CONNECTOR_PROJECT_NAME_TOO_LONG',
  /** The project key could not be resolved for the folder. */
  CONNECTOR_KEY_RESOLUTION_FAILED: 'CONNECTOR_KEY_RESOLUTION_FAILED',
  /** The folder has an uncommitted or unpushed change; nothing was written into it. */
  CONNECTOR_FOLDER_DIRTY: 'CONNECTOR_FOLDER_DIRTY',
  /** The branch is protected (invite-only). */
  CONNECTOR_BRANCH_PROTECTED: 'CONNECTOR_BRANCH_PROTECTED',
  /** The folder has no keep.lock, or is not on a branch after checkout. */
  CONNECTOR_KEEP_MISSING: 'CONNECTOR_KEEP_MISSING',
  /** Switching the folder onto the branch failed. */
  CONNECTOR_CHECKOUT_FAILED: 'CONNECTOR_CHECKOUT_FAILED',
  /** git refused to read a repo's remote (for example "dubious ownership"); the repo is reported, not silently treated as unmatched. */
  CONNECTOR_REMOTE_UNREADABLE: 'CONNECTOR_REMOTE_UNREADABLE',
  /** The discovery commit was refused: a path it would commit already had uncommitted changes before the run. */
  CONNECTOR_COMMIT_WOULD_MIX: 'CONNECTOR_COMMIT_WOULD_MIX',
  /** The discovery commit was refused: the branch name is not a valid git branch name. */
  CONNECTOR_COMMIT_BRANCH_INVALID: 'CONNECTOR_COMMIT_BRANCH_INVALID',
  /** The discovery commit was refused: the branch name is already taken. */
  CONNECTOR_COMMIT_BRANCH_EXISTS: 'CONNECTOR_COMMIT_BRANCH_EXISTS',
  /** The discovery commit was refused: the repo has no git identity (user.name / user.email). */
  CONNECTOR_GIT_IDENTITY_MISSING: 'CONNECTOR_GIT_IDENTITY_MISSING',
  /** The discovery commit failed in git and was rolled back. */
  CONNECTOR_COMMIT_FAILED: 'CONNECTOR_COMMIT_FAILED',
  // --- Piped values: `<cmd> | capy edit NAME`, `<cmd> | capy add NAME` ---
  /**
   * `capy edit` with no name and no terminal. There is nothing to draw the
   * table on and no variable named to take a piped value for. Exit 3.
   */
  EDIT_NEEDS_TTY: 'EDIT_NEEDS_TTY',
  /** `capy edit NAME` piped mode only: the active profile is local-only, which has no piped path yet. */
  EDIT_STDIN_LOCAL_ONLY: 'EDIT_STDIN_LOCAL_ONLY',
  /** A piped value was empty after stripping one trailing line ending. Nothing is written. Shared by `capy edit` and `capy add`. */
  STDIN_EMPTY: 'STDIN_EMPTY',
  /** A piped value was over 1 MiB. Reading stops at the cap; nothing is written. Shared by `capy edit` and `capy add`. */
  STDIN_TOO_LARGE: 'STDIN_TOO_LARGE',
  /** `capy add` piped mode takes exactly one variable name per pipe. Exit 3. */
  ADD_STDIN_ONE_NAME: 'ADD_STDIN_ONE_NAME',
  /** `capy add` piped mode: the variable already exists and `--force` was not passed. Exit 3. */
  ADD_VAR_EXISTS: 'ADD_VAR_EXISTS',
  /** `--web` was passed. The browser screens were removed and the command is not run. Exit 1. */
  WEB_MODE_REMOVED: 'WEB_MODE_REMOVED',
  // --- Project → repo links (CAP-697) and shared secret edits (CAP-698) ---
  // The first four match the service copy's order and spelling.
  /** A keep.lock's project is already linked to other repos, none of them this one (likely a copied keep.lock). A warning, never a failure. */
  KEEP_LOCK_REPO_MISMATCH: 'KEEP_LOCK_REPO_MISMATCH',
  /** `capy secrets set NAME`: NAME matches more than one row (distinct values) and neither `--row` nor `--all-rows` was given. Exit 3. */
  SECRET_AMBIGUOUS: 'SECRET_AMBIGUOUS',
  /** A project of the run is linked to more than one repo row and no `--pr-repo` chose one. Exit 3, with an elicitation. Nothing was changed. */
  PR_REPO_AMBIGUOUS: 'PR_REPO_AMBIGUOUS',
  /** `capy secrets set --confirm <plan_id>`: the plan recomputed now is not the plan that was confirmed. Nothing was changed. */
  PLAN_CHANGED: 'PLAN_CHANGED',
  /** `PUT /orgs/:orgId/projects/:projectId/repos` refused a project that is not a repo project (e.g. the system store). */
  PROJECT_KIND_UNSUPPORTED: 'PROJECT_KIND_UNSUPPORTED',
  // Added by CAP-698 beyond the service copy (the service copy needs them only if the service ever sends them).
  /** `capy secrets set NAME` without `--dry-run` and without `--confirm <plan_id>`. The refusal carries the plan. Exit 3. */
  PLAN_CONFIRM_REQUIRED: 'PLAN_CONFIRM_REQUIRED',
  /** `capy secrets set NAME`: no row has that name, or a `--row` id matches no row. */
  SECRET_NOT_FOUND: 'SECRET_NOT_FOUND',
  /** `capy secrets set NAME`: the selection (rows minus `--exclude`) left no location to change. */
  SECRETS_NOTHING_SELECTED: 'SECRETS_NOTHING_SELECTED',
  /** `capy secrets set NAME`: the run finished but at least one location or repo failed. Exit 1. */
  SECRETS_PARTIAL: 'SECRETS_PARTIAL',
  // --- Project soft delete and restore (CAP-729) ---
  /** The service answered 410: the project was deleted. Sent by every route that takes a project id. Never an invitation to recreate it. */
  PROJECT_DELETED: 'PROJECT_DELETED',
  /** Delete or restore was called by someone who is not an org owner (403). Reaches the client as a PERMISSION_DENIED whose `details.code` is this. */
  PROJECT_DELETE_OWNER_ONLY: 'PROJECT_DELETE_OWNER_ONLY',
  /** Delete without `--force` while the project has unrevoked deploy tokens (409). The body lists them. */
  PROJECT_HAS_LIVE_DEPLOY_TOKENS: 'PROJECT_HAS_LIVE_DEPLOY_TOKENS',
  /** Restore called on a project that is not deleted (409). */
  PROJECT_NOT_DELETED: 'PROJECT_NOT_DELETED',
  /** Delete called on the org's system store (403). Reaches the client as a PERMISSION_DENIED whose `details.code` is this. */
  SYSTEM_STORE_IMMUTABLE: 'SYSTEM_STORE_IMMUTABLE',
  /** `capy project delete` / `project restore`: the name matched more than one project and there is no terminal to ask which. Exit 3 with a pick-one `elicitation` (a form whose field has `options`). */
  PROJECT_AMBIGUOUS: 'PROJECT_AMBIGUOUS',
  /** A destructive command needs a yes and there is no terminal to ask, and `--yes` was not passed. Exit 3. */
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
  /** `capy project create` with no name and nobody to ask (agent mode). The refusal carries an `elicitation` form. Exit 3. */
  PROJECT_NAME_REQUIRED: 'PROJECT_NAME_REQUIRED',
  /** `capy project create`: the name is empty or has characters other than letters, numbers, hyphens and underscores. Exit 1. */
  PROJECT_NAME_INVALID: 'PROJECT_NAME_INVALID',
  /** `capy project create`: the organization already has a project with that name (the service answered 409). Exit 1. */
  PROJECT_NAME_EXISTS: 'PROJECT_NAME_EXISTS',
  /** `capy project create` with a name but no `--branch`, and nobody to ask (agent mode). The refusal carries an `elicitation` form. Exit 3. */
  BRANCH_NAME_REQUIRED: 'BRANCH_NAME_REQUIRED',
  /** `capy project create --branch`: a name the service would refuse (see `core/branchNameRule.ts`). Nothing is created. Exit 1. */
  BRANCH_NAME_INVALID: 'BRANCH_NAME_INVALID',
  /** `capy project create`: the project was created but its first branch was not. The refusal carries the project. Exit 1. */
  BRANCH_CREATE_FAILED: 'BRANCH_CREATE_FAILED',
  /** `capy project create` with a name and branch but no `--protected`, or `capy checkout NAME -b --json` with neither `--protected` nor `--no-protected`, and nobody to ask (agent mode). The refusal carries an `elicitation` form. Exit 3. */
  BRANCH_PROTECTION_REQUIRED: 'BRANCH_PROTECTION_REQUIRED',
  /** `capy project create --protected` with something other than yes or no. Nothing is created. Exit 1. */
  BRANCH_PROTECTION_INVALID: 'BRANCH_PROTECTION_INVALID',
  /** `--share-setup` was given a word other than yes or no. */
  SHARE_SETUP_INVALID: 'SHARE_SETUP_INVALID',
  /** `--pr` was given a word other than yes or no (CAP-954). In agent mode `--pr no` leaves the pull request out of `git`. */
  SETUP_PR_INVALID: 'SETUP_PR_INVALID',
  /** `--folder` names something that is not an existing folder. */
  FOLDER_NOT_FOUND: 'FOLDER_NOT_FOUND',
  /** `--encrypt-env` was given a word other than yes or no. */
  ENCRYPT_ENV_INVALID: 'ENCRYPT_ENV_INVALID',
  /** CAP-936: `--choice` is not existing, new, import or skip. */
  SETUP_CHOICE_INVALID: 'SETUP_CHOICE_INVALID',
  /** CAP-936: `--discover` or `--deployments` is not yes or no. */
  SETUP_SCOPE_INVALID: 'SETUP_SCOPE_INVALID',
  /** CAP-936: the typed `--choice` doesn't fit the folder (its .env, the org's projects) or the typed `--project`. */
  SETUP_CHOICE_UNAVAILABLE: 'SETUP_CHOICE_UNAVAILABLE',
  /** `capy setup` is about to start a pairing and the agent gave no `--title` / `--description` for Keep's unlock request. Nothing is started. Exit 1. */
  SETUP_INTENT_REQUIRED: 'SETUP_INTENT_REQUIRED',
  // CAP-921: the Keep conversation (capy setup, and capy setup --wait --flow).
  CONVERSATION_OPEN: 'CONVERSATION_OPEN',
  CONVERSATION_WAITING: 'CONVERSATION_WAITING',
  /** CAP-983 (spec 3o): Keep was to open the conversation by itself in the pairing tab and has not within 45 seconds. Show the link now. Exit 3. */
  CONVERSATION_STEP_DONE: 'CONVERSATION_STEP_DONE',
  /** CAP-977: setup asked again the exact form the human just answered in Keep. The CLI does not post it a second time; the step is failed in Keep with one note. Exit 1. */
  CONVERSATION_STEP_REPEATED: 'CONVERSATION_STEP_REPEATED',
  CONVERSATION_AGENT_NEEDED: 'CONVERSATION_AGENT_NEEDED',
  CONVERSATION_DONE: 'CONVERSATION_DONE',
  CONVERSATION_CANCELLED: 'CONVERSATION_CANCELLED',
  /** CAP-980: setup finished here, but the end record did not reach Keep's page (it expires on its own). */
  CONVERSATION_END_NOT_SENT: 'CONVERSATION_END_NOT_SENT',
  CONVERSATION_ENDED: 'CONVERSATION_ENDED',
  CONVERSATION_EXPIRED: 'CONVERSATION_EXPIRED',
  CONVERSATION_NOT_OPENED: 'CONVERSATION_NOT_OPENED',
  CONVERSATION_NOT_FOUND: 'CONVERSATION_NOT_FOUND',
  CONVERSATION_CHOICE_REQUIRED: 'CONVERSATION_CHOICE_REQUIRED',
  CONVERSATION_LEASE_INVALID: 'CONVERSATION_LEASE_INVALID',
  CONVERSATION_REFUSED: 'CONVERSATION_REFUSED',
  CONVERSATION_NOTE_BLOCKED: 'CONVERSATION_NOTE_BLOCKED',
  CONVERSATION_NOTE_INVALID: 'CONVERSATION_NOTE_INVALID',
  CONVERSATION_LOCAL_KEY_MISSING: 'CONVERSATION_LOCAL_KEY_MISSING',
  CONVERSATION_UNAVAILABLE: 'CONVERSATION_UNAVAILABLE',
  /** `capy projects rename`: the service renamed the project but this folder's keep.lock could not be rewritten. The refusal carries the renamed project. Exit 1. */
  KEEP_LOCK_UPDATE_FAILED: 'KEEP_LOCK_UPDATE_FAILED',
  /** A command that acts on "the active organization" has none (no keep.lock here) and the person belongs to several, with nobody to ask. Exit 3. */
  ORG_SELECTION_REQUIRED: 'ORG_SELECTION_REQUIRED',
  /** `--org` names another organization than this folder's keep.lock: the folder decides (spec 3l). */
  ORG_FOLDER_MISMATCH: 'ORG_FOLDER_MISMATCH',
  /** `GET /orgs/:orgId/repos` answered 404: the service predates project -> repo links. Never a failure of the command that asked. */
  REPO_LINKS_UNSUPPORTED: 'REPO_LINKS_UNSUPPORTED',
  /** `--dry-run` on a path that would prompt (the `capy edit` TUI, an interactive `capy add`, `capy remove`'s confirmation): it cannot preview, and a dry run never runs for real. Exit 1. */
  DRY_RUN_UNSUPPORTED: 'DRY_RUN_UNSUPPORTED',
  /** A `gh` call (the GitHub reads and writes of the keep.lock PR step, `capy secrets`) did not answer in time and was stopped. */
  GITHUB_TIMEOUT: 'GITHUB_TIMEOUT',
  /** The Capy service answered 429 (too many requests) and the bounded retries ran out. Decided by the status code. */
  RATE_LIMITED: 'RATE_LIMITED',
  /** GitHub refused with a rate limit (429, or 403 with a `retry-after` / `x-ratelimit-remaining: 0` header) and the bounded retries ran out. */
  GITHUB_RATE_LIMITED: 'GITHUB_RATE_LIMITED',
  // --- `capy deploy dokploy --discover` (CAP-703) ---
  /** A plan entry's `service_id` names no Dokploy service (path-precise: `entries[i].service_id`). */
  SERVICE_NOT_FOUND: 'SERVICE_NOT_FOUND',
  /** Two plan entries assign the same (project_id, branch) (path-precise: the later `entries[i]`). */
  DUPLICATE_ENTRY: 'DUPLICATE_ENTRY',
  /** A plan entry would add a Dokploy target to a project branch that already has a Dokploy target for a DIFFERENT service. */
  TARGET_EXISTS: 'TARGET_EXISTS',
  /** A plan entry's project has no GitHub repo link, so no deploy.json PR can be opened for it. */
  NO_REPO_LINK: 'NO_REPO_LINK',
  /** A plan entry's service tracks a repo that is not one of its project's linked repos. */
  REPO_MISMATCH: 'REPO_MISMATCH',
  /** `--plan <file>` could not be read as a file. */
  PLAN_FILE_UNREADABLE: 'PLAN_FILE_UNREADABLE',
  /** The plan failed validation; the refusal carries `errors: [{ path, code }]`. Nothing was changed. */
  PLAN_INVALID: 'PLAN_INVALID',
  /** `--confirm <plan_id>` without `--plan <file>`. */
  PLAN_REQUIRED: 'PLAN_REQUIRED',
  /** `--discover` on a `capy deploy` target that has no discovery (only `dokploy` has one). */
  DISCOVER_UNSUPPORTED_TARGET: 'DISCOVER_UNSUPPORTED_TARGET',
  /** `--confirm` wrote some repos' deploy.json PRs and at least one repo failed; the refusal lists `failed: [{ repo, code }]`. Exit 1. */
  DISCOVER_PARTIAL: 'DISCOVER_PARTIAL',
  // --- `capy secrets deploy` and the `capy secrets` deploy key (CAP-704) ---
  /** `capy secrets deploy`: the run finished but at least one target failed, or a stop left some undone. Exit 1. */
  DEPLOY_BATCH_PARTIAL: 'DEPLOY_BATCH_PARTIAL',
  /** `capy secrets deploy`: the selection has no Dokploy CI-mode target on the default branch to deploy. */
  DEPLOY_NOTHING_TO_DEPLOY: 'DEPLOY_NOTHING_TO_DEPLOY',
  /** A batch deploy target ships a variable that is not in its Capy branch. Nothing was pushed to the platform. */
  DEPLOY_VARS_MISSING: 'DEPLOY_VARS_MISSING',
  /** `capy deploy`: none of the target's variables are in this folder's `.env`, so the deploy would remove them all from the platform. Nothing was pushed. */
  DEPLOY_REMOVES_ALL_VARS: 'DEPLOY_REMOVES_ALL_VARS',
  /** A batch deploy target's preflight refused and gave no code of its own. Nothing was pushed to the platform. */
  DEPLOY_PREFLIGHT_FAILED: 'DEPLOY_PREFLIGHT_FAILED',
  /** A batch deploy target's delivery to the platform failed and gave no code of its own. */
  DEPLOY_PUSH_FAILED: 'DEPLOY_PUSH_FAILED',
  /** CAP-979: `capy deploy <name>` named a minimal target discovery wrote (a kind, no variables or options yet). Nothing ran; the message names the command that fills it. */
  DEPLOY_TARGET_INCOMPLETE: 'DEPLOY_TARGET_INCOMPLETE',
  // --- `capy deploy` through a connector ---
  /** No key for this provider is saved for the organization, or only its import key is, and nobody can answer here. */
  DEPLOY_KEY_MISSING: 'DEPLOY_KEY_MISSING',
  /** A person has to choose which saved key to use, and nobody can say here. The message lists the labels. */
  SAVED_KEY_CHOICE_REQUIRED: 'SAVED_KEY_CHOICE_REQUIRED',
  /** `--key` names no key saved for this provider. What was typed is never repeated: it can be a real key. */
  SAVED_KEY_NOT_FOUND: 'SAVED_KEY_NOT_FOUND',
  /** The provider didn't accept the key. */
  DEPLOY_KEY_REJECTED: 'DEPLOY_KEY_REJECTED',
  /** The provider has nothing under the target's settings. */
  DEPLOY_PLACE_NOT_FOUND: 'DEPLOY_PLACE_NOT_FOUND',
  /** The provider refused a request, or asked to wait longer than Capy does. */
  DEPLOY_PROVIDER_REFUSED: 'DEPLOY_PROVIDER_REFUSED',
  /** The provider gave no clear answer. After a write, the message says that something may have changed. */
  DEPLOY_PROVIDER_UNREACHABLE: 'DEPLOY_PROVIDER_UNREACHABLE',
  /** A reply doesn't have what the connector says it has. */
  DEPLOY_REPLY_UNEXPECTED: 'DEPLOY_REPLY_UNEXPECTED',
  /** Something the connector needs before a delivery isn't so. The message is the next step. Nothing was written. */
  DEPLOY_CHECK_FAILED: 'DEPLOY_CHECK_FAILED',
  /** The provider would change a value, so nothing was written. Names only. */
  DEPLOY_VALUE_UNSUPPORTED: 'DEPLOY_VALUE_UNSUPPORTED',
  /** The values are saved, and the provider says the deployment failed. */
  DEPLOY_RELEASE_FAILED: 'DEPLOY_RELEASE_FAILED',
  /** The values are saved, and the deployment had not finished when Capy stopped waiting. */
  DEPLOY_RELEASE_UNCONFIRMED: 'DEPLOY_RELEASE_UNCONFIRMED',
  // --- `capy deploy` through a connector that keeps one record for each variable ---
  /** The provider's list of variables has more than it returned. Nothing was written. */
  DEPLOY_LIST_INCOMPLETE: 'DEPLOY_LIST_INCOMPLETE',
  /** The target names an environment the connector has no way to find. Nothing was written. */
  DEPLOY_ENVIRONMENT_UNKNOWN: 'DEPLOY_ENVIRONMENT_UNKNOWN',
  /** The provider answered a write as a success, but listed it as failed. */
  DEPLOY_WRITE_REFUSED: 'DEPLOY_WRITE_REFUSED',
  /** This environment was taken off a shared variable, and it may have none now. Deploying again gives it one. */
  DEPLOY_SPLIT_NOT_RESTORED: 'DEPLOY_SPLIT_NOT_RESTORED',
  /** It would replace a value the provider never shows, for the first time for this target, and nobody said yes. Nothing was written. */
  DEPLOY_HIDDEN_REPLACE_UNCONFIRMED: 'DEPLOY_HIDDEN_REPLACE_UNCONFIRMED',
  /** The provider took a value, and holds a different one now. */
  DEPLOY_VALUE_NOT_KEPT: 'DEPLOY_VALUE_NOT_KEPT',
  // --- capy secrets set: a write is only done once the server holds it ---
  /**
   * `capy secrets set`: the server answered a push for a location but, read back after it (and once more after a second push),
   * did not hold the new value for that branch. The location is reported failed; nothing is reported updated that did not read back.
   */
  SECRET_NOT_PERSISTED: 'SECRET_NOT_PERSISTED',
  /**
   * The server could not save a keep write because other writes to the same project's keep kept conflicting with it (HTTP 409).
   * Nothing was saved by that call. `capy secrets set` pushes the location once more, then reports it failed with this code.
   */
  KEEP_WRITE_CONFLICT: 'KEEP_WRITE_CONFLICT',
  // --- A git repo belongs to one organization ---
  /** The folder's tracked keep.lock names organization A, and `capy redeem` or `capy org` was asked to bring organization B into it. Nothing in the folder was changed. Exit 1. */
  REPO_ORG_MISMATCH: 'REPO_ORG_MISMATCH',
  // --- Bare `capy` in a folder that is not a project yet, with nobody to ask (agent mode) ---
  /** Bare `capy` in an unlinked folder, in agent mode, has questions left to answer. The refusal carries one `elicitation` form with every unanswered question. Nothing was created or written. Exit 3. */
  INIT_INPUT_REQUIRED: 'INIT_INPUT_REQUIRED',
  /** Bare `capy` could not read the organization's projects (the lookup failed, which is not the same as "it has none"). Nothing was created. Exit 1. */
  PROJECT_LOOKUP_FAILED: 'PROJECT_LOOKUP_FAILED',
  /** Bare `capy` in a folder whose earlier setup did not finish, given answers (`--org`, `--name`, `--branch`, `--protected`) that differ from that setup's. Nothing was changed. Exit 1. */
  SETUP_PENDING_MISMATCH: 'SETUP_PENDING_MISMATCH',
  // --- `capy kick` in agent mode ---
  /** `capy kick <email>`: no member of the organization has that email. Nothing was changed. Exit 1. */
  MEMBER_NOT_FOUND: 'MEMBER_NOT_FOUND',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
