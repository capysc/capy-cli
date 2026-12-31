/**
 * Deploy adapter contract.
 *
 * Each adapter encapsulates one secret-delivery shape (cf-worker, cf-pages,
 * vercel, fly, …). The deploy flow:
 *
 *   1. picker chooses adapter id → user fills/confirms TargetConfig
 *   2. preflight runs BEFORE any decryption (fail fast, no plaintext exposure)
 *   3. capy decrypts current branch → calls adapter.deploy(config, env)
 *   4. adapter shells out to vendor CLI / API to push secrets and ship code
 */

import type { Classification } from './classify';
import type { ResolveDokployApiKeyResult, TargetCheck } from './dokployApi';
import type { OutKey } from './outAdapter';
import type { ResolveVercelTokenResult } from './vercelTargetApi';
import type { TargetConflict } from '../sync/conflicts';
import type { ErrorCode } from '../types/index';

export type DeployMode = 'direct' | 'ci';

/**
 * Fields a caller (`deployCommand.ts`) can pre-resolve ONCE per command and
 * thread into every adapter call that needs them — currently only the
 * Dokploy adapter reads any of these. `resolvedApiKey` lets the caller
 * resolve the org system store's Dokploy key a single time and reuse it
 * across `preflight()`, `deploy()` and `onRemove()`, so the store is asked
 * (and an admin prompted) at most once per command — see
 * `dokployApi.ts#resolveDokployApiKey`. Every field is optional: an adapter
 * that doesn't need one, or a caller that didn't pre-resolve, leaves it out
 * and the adapter falls back to resolving for itself.
 */
export interface AdapterCallContext {
  /** Org id for this run, when known (e.g. from keep.lock). */
  orgId?: string;
  /** Run against the dev service. */
  devMode?: boolean;
  /** Whether this run can prompt a human. */
  interactive?: boolean;
  /** A Dokploy API key pre-resolved by the caller — see `AdapterCallContext`'s own doc. */
  resolvedApiKey?: ResolveDokployApiKeyResult;
  /**
   * A Vercel token pre-resolved by the caller, once per command — set only
   * for a Vercel target in API mode (CAP-696). Same idea as `resolvedApiKey`:
   * the system store is asked at most once, and an admin prompted at most once.
   */
  resolvedVercelToken?: ResolveVercelTokenResult;
  /** `--key`: the label of the saved key a person wants used. */
  keyLabel?: string;
  /** The key a connector's delivery uses, found once per command. */
  resolvedOutKey?: OutKey;
}

export interface TargetConfig {
  /** Stable identifier the user references with `capy deploy <name>`. */
  name: string;
  /** Adapter id — e.g. 'cf-worker', 'cf-pages'. */
  kind: string;
  /** capy branch to ship from. Per-target so worker-prod/-staging differ. */
  branch: string;
  /** Variable names this target consumes. */
  vars: string[];
  /**
   * The full set of project vars available on `branch` when `vars` was last
   * confirmed. Lets a deploy tell a genuinely-new project var (which would be
   * silently dropped) apart from one the user intentionally left unselected,
   * and re-confirm the selection when the project's var set drifts.
   */
  knownVars?: string[];
  /** Free-form adapter-specific options (worker name, build cmd, etc.). */
  options: Record<string, unknown>;
  /**
   * 'direct' — capy commits keep.lock + pushes secrets + ships code now.
   * 'ci'     — capy commits keep.lock on a branch + pushes secrets + opens
   *            a PR. Actual deploy runs in CI on merge.
   * Defaults to 'direct' for back-compat with targets saved before this
   * field existed.
   */
  mode?: DeployMode;
  /**
   * For CI mode only: the git branch the deploy PR opens AGAINST. Typically
   * `main` (production rollout via main-merge) or a long-lived
   * environment branch like `staging`. Persisted per target so the user
   * doesn't re-pick on every deploy. Ignored in 'direct' mode.
   */
  gitBaseBranch?: string;
}

export interface DetectedDefaults {
  /** Pre-filled fields to seed the picker prompts. */
  options?: Record<string, unknown>;
  /** Suggested var names (adapter sniffs config files). */
  suggestedVars?: string[];
  /** One-line summary shown in the picker for transparency. */
  summary?: string;
}

/**
 * A non-blocking heads-up an adapter wants shown either way — e.g. Dokploy's
 * "this var is also set on the platform and will be ignored at boot". `code`
 * is the stable signal a caller could branch on; `message` is what the CLI
 * prints, pre-composed by the adapter so no generic code has to know every
 * adapter's warning vocabulary.
 */
export interface DeployWarning {
  code: string;
  names: readonly string[];
  message: string;
}

export interface PreflightResult {
  ok: boolean;
  /** Human-readable explanation if ok=false; the deploy flow prints this. */
  reason?: string;
  /** Optional fix-it hint shown alongside reason. */
  hint?: string;
  /**
   * Machine-readable companion to `reason` (Rule 5: never parse `reason`'s
   * prose to decide anything). Optional and additive — most refusals here
   * predate this field and still carry `reason` alone; new refusals should
   * set both.
   */
  code?: ErrorCode;
  /** Where to get a missing or rejected API key (same shape as `Blocked.link`). Additive; set only by key refusals. */
  link?: { label: string; url: string };
  /** One plain instruction for the human that goes with `link`. */
  remedy?: string;
  /** Non-blocking heads-up(s), shown whether or not ok is true. */
  warnings?: readonly DeployWarning[];
}

export interface DeployStep {
  label: string;
  status: 'ok' | 'fail' | 'skip';
  detail?: string;
  /** URL surfaced to the user (deployed worker URL, pages URL). */
  url?: string;
  /** Machine-readable companion to `detail` on a `'fail'` step — see `PreflightResult.code`'s own doc. */
  code?: ErrorCode;
  /** Where to get a missing or rejected API key — see `PreflightResult.link`. */
  link?: { label: string; url: string };
  /** See `PreflightResult.remedy`. */
  remedy?: string;
}

export interface DeployResult {
  ok: boolean;
  steps: DeployStep[];
  /**
   * Free-form block printed after the steps — for one-time follow-up the
   * user must do by hand (e.g. aws-ssm's task-definition wiring snippet).
   */
  epilogue?: string;
  /** Non-blocking heads-up(s) about the deploy that just ran. */
  warnings?: readonly DeployWarning[];
  /**
   * Target conflicts (CAP-717; only an adapter with `readsLiveValues`): delivered names whose live value on
   * the platform was changed outside Capy. On a failed result they are unanswered and NOTHING was written; on a
   * dry run with a `targetCheck` they are the preview. Fingerprints only.
   */
  conflicts?: readonly TargetConflict[];
  /** Names the delivery left alone because the platform's value was kept (`remote`): not written, not to be recorded as delivered. */
  skipped?: readonly string[];
}

export interface DeployContext extends AdapterCallContext {
  /** Decrypted env for the chosen branch. Adapter may filter to config.vars. */
  env: Record<string, string>;
  /**
   * Minted _SECRETS_BLOB + _DEPLOY_KEY for build-time secret injection (the
   * pair `capy run` consumes). Present only when the adapter sets
   * `needsDeployToken`; the deploy flow mints it instead of decrypting `env`.
   * The bundle holds only the target's selected `vars`. `deployId` is what
   * `capy deploy revoke` takes.
   */
  deployToken?: { secretsBlob: string; deployKey: string; deployId?: string };
  /** Set by `capy deploy --dry-run`. Adapter must not push anything. */
  dryRun: boolean;
  /**
   * When true, push secrets only — don't ship code. Used by CI mode where
   * the CI pipeline runs the actual deploy after the PR merges.
   */
  secretsOnly?: boolean;
  /**
   * `--no-deploy` (CAP-679): write and verify the target's configuration,
   * but skip the trigger + poll step — the user, or the platform's own
   * auto-deploy, ships it later. Distinct from `secretsOnly`: that one is
   * CI mode's own "a pipeline deploys this on merge" story with its own
   * epilogue copy; this is a direct-mode caller explicitly asking to write
   * without shipping right now. An adapter that doesn't support write-only
   * delivery ignores this field and behaves as if it were unset.
   */
  noDeploy?: boolean;
  /** Folder-only setup updates provider settings without opening a release PR. */
  readonly manualRelease?: boolean;
  /** cwd of the user's invocation. */
  cwd: string;
  /**
   * CAP-717, an adapter with `readsLiveValues` only: compare each delivered name with the platform's live value
   * before writing. Absent: no comparison (the delivery is as it always was). With `dryRun` it reads and reports
   * `conflicts` and writes nothing.
   */
  targetCheck?: TargetCheck;
  /**
   * Names on the branch that exist with no value yet (placeholders, core/placeholder.ts). A target var in this list
   * is never written: the platform keeps its own value. Vercel only; absent: none.
   */
  placeholders?: readonly string[];
  /**
   * Vercel API mode: replacing a value Vercel holds as sensitive. `delivered` are the target vars Capy has delivered to
   * this target before (a delivery record in keep.lock): the first replacement of the others needs a yes.
   * `allowed` is `--replace-sensitive`. `ask` is set only where a person can answer; it resolves the answer.
   */
  sensitiveReplace?: {
    readonly delivered: readonly string[];
    readonly allowed: boolean;
    readonly ask?: (names: readonly string[]) => Promise<boolean>;
  };
  /**
   * Deliver only the names in `config.vars`, leaving every other line Capy already manages on the platform exactly
   * as it is (the batch deploy of picked variables, CAP-715). Absent: the managed block holds the target's vars.
   */
  keepOtherManaged?: boolean;
}

export type AdapterVarKind = 'runtime' | 'build-time';

/**
 * What happened (or didn't) when `onRemove` offered to clean up something an
 * adapter left outside `.capy/deploy.json` — e.g. Dokploy's Capy-managed env
 * block. `code` is the stable signal; `detail` and `manualHint` are prose
 * the adapter composed for the terminal to print verbatim.
 */
export interface RemoveOfferResult {
  /** Whether the adapter changed anything outside the local target config. */
  ok: boolean;
  /** Stable reason code — never parsed as prose by the caller. */
  code: string;
  /** One line printed either way. */
  detail: string;
  /** Shown only when nothing was changed automatically — the manual steps. */
  manualHint?: string;
}

/** What `onRemove` needs from the caller to ask its yes/no question. */
export interface RemoveOfferContext extends AdapterCallContext {
  cwd: string;
  /** False outside a TTY — `confirm` never prompts when this is false. */
  interactive: boolean;
  /** Asks a yes/no question; resolves `false` without prompting when !interactive. */
  confirm(message: string): Promise<boolean>;
  /**
   * `--no-deploy` (CAP-679): after stripping whatever this adapter left
   * outside `.capy/deploy.json`, skip the redeploy/restart that would
   * otherwise apply the reverted config right away.
   */
  noDeploy?: boolean;
}

export type TargetSetup = Readonly<{
  /** `--key`: the label of the saved key a person wants used. */
  keyLabel?: string;
  cwd: string;
  branchVars: string[];
  detectedOpts: Readonly<Record<string, string>>;
  existingOpts: Readonly<Record<string, string>>;
  orgId?: string;
  readOnly?: boolean;
}>;

/** `adapter`: what delivers with these options, when that depends on them. */
export type TargetOptions = Readonly<{ options: Record<string, unknown>; productionBranch?: string; adapter?: DeployAdapter }>;
export type RepairResult = Readonly<{target: TargetConfig; message: string}> | 'stop' | undefined;

export interface DeployAdapter {
  /** Optional capabilities. Only the selected adapter can ask for its configuration or credentials. */
  readonly setup?: (input: TargetSetup) => Promise<TargetOptions>;
  readonly repair?: (cwd: string, target: TargetConfig, unattended: boolean) => Promise<RepairResult>;
  readonly describeDelivery?: (target: TargetConfig) => string;
  readonly confirmSensitive?: (names: readonly string[]) => Promise<boolean>;
  readonly requiresPinsForCi?: boolean;
  readonly resolveAccess?: (adapter: DeployAdapter, target: TargetConfig, context: AdapterCallContext) => Promise<AdapterCallContext>;
  readonly deliveryRef?: (options: Readonly<Record<string, unknown>>) => Record<string, string> | undefined;
  /** Stable canonical id used in CLI flags and config files. */
  id: string;
  /** Human-readable name shown in pickers. */
  label: string;
  /** Short description shown under label in pickers. */
  description: string;
  /**
   * Which classification bucket this adapter consumes:
   *   - 'runtime'   : non-public secrets the vendor injects at request time
   *                   (cf-worker, vercel server actions, fly secrets).
   *   - 'build-time': VITE_, NEXT_PUBLIC_, PUBLIC_ vars that get baked into
   *                   the public JS bundle at compile time (cf-pages,
   *                   vercel static, netlify).
   * Drives picker copy + defense-in-depth checks (refuse runtime vars in a
   * build-time target, or vice versa, since misclassification = secret
   * leak or bundle-time miss).
   */
  varKind: AdapterVarKind;
  /**
   * Optional override for which vars the picker pre-checks by default (the user
   * can still toggle any). When omitted, the picker uses the varKind bucket
   * (build-time → public-prefixed names, runtime → the rest). Vercel sets this
   * to "all" because its single env store serves BOTH build-time vars (which
   * Vercel inlines into the browser bundle by prefix) and runtime secrets
   * (server-side) — pre-checking only one bucket would silently drop half the
   * app's env.
   */
  presumeVars?(cls: Classification): string[];
  /**
   * Mode the picker pre-selects on first config when there's no saved
   * preference. Adapters whose vendor has turnkey git-CI (Vercel, Netlify,
   * CF Pages with git integration) should set 'ci' — the deploy PR is the
   * deploy signal. Adapters where capy is the deploy actor (cf-worker
   * without GH Actions) should set 'direct'.
   */
  defaultMode: DeployMode;
  /**
   * When true, this adapter ONLY deploys via CI: capy opens the keep.lock PR
   * and the vendor's git integration builds + ships on merge. capy never runs
   * the vendor CLI locally, so there is no 'direct' mode to choose. The picker
   * skips the direct/CI question (forced to 'ci') and `capy deploy` forces
   * mode='ci' regardless of any saved or ad-hoc target mode. Vercel sets this.
   */
  ciOnly?: boolean;
  /** Set when `--key` can name one of the organization's saved keys for this provider. */
  readonly takesSavedKey?: true;
  /**
   * When true, the deploy flow mints a _SECRETS_BLOB + _DEPLOY_KEY and passes it
   * as `ctx.deployToken` (instead of decrypting individual vars into `ctx.env`).
   * For build-time adapters that inject secrets via `capy run` at build, rather
   * than setting each secret as a plaintext vendor env var.
   */
  needsDeployToken?: boolean;
  /**
   * When true the adapter can read the platform's live values before it writes, and honours
   * `DeployContext.targetCheck` (CAP-717: Dokploy). Other platforms cannot be read back.
   */
  readsLiveValues?: boolean;
  /**
   * Hard requirements: binaries that must be on PATH, env vars that must be
   * set (typically only in CI), and an adapter-specific auth check. Any
   * failure here aborts BEFORE decryption.
   */
  requires: {
    binaries: string[];
    env?: string[];
  };
  /** Sniff the user's cwd for config files; pre-fill picker defaults. */
  detect(cwd: string): Promise<DetectedDefaults>;
  /**
   * Validate config + binaries + auth without performing the deploy.
   * `keepLockPath`: keep.lock's path relative to the repo root, for a caller with no
   * checkout (the batch deploy). Absent: worked out from `cwd`, as `capy deploy` does.
   */
  preflight(config: TargetConfig, ctx: { cwd: string; keepLockPath?: string } & AdapterCallContext): Promise<PreflightResult>;
  /** Push secrets + deploy code. Adapter prints its own progress. */
  deploy(config: TargetConfig, ctx: DeployContext): Promise<DeployResult>;
  /**
   * Optional side effect run when `capy deploy remove` drops this target,
   * for adapters that left something outside `.capy/deploy.json` (Dokploy's
   * Capy-managed env block). Returning `null` means there is nothing to
   * offer for this config. Local target removal always proceeds regardless
   * of this hook's outcome — it is a best-effort cleanup, not a gate.
   */
  onRemove?(config: TargetConfig, ctx: RemoveOfferContext): Promise<RemoveOfferResult | null>;
}
