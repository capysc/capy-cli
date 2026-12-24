/**
 * Vercel adapter.
 *
 * Code deploy is CI: `capy deploy` opens the keep.lock PR against the target
 * branch and Vercel's git integration builds + ships on merge. Secret delivery
 * is done HERE, by pushing each var as a plaintext Environment Variable into
 * Vercel (scoped to the right Vercel environment) via the `vercel env` CLI —
 * the same shape as cf-worker's `wrangler secret bulk`. The values are live in
 * Vercel's store before the build runs, so the build reads them natively and
 * needs NO `capy run` decrypt step. Vercel's single env store serves both the
 * build (it inlines `NEXT_PUBLIC_*`/`VITE_*` into the browser bundle by prefix)
 * and the server runtime, so a target typically pushes all of the app's vars.
 *
 * Target → Vercel environment mapping is explicit, via `options.vercelEnv`:
 *   - 'production' → Vercel `production`
 *   - 'preview'    → Vercel `preview`, scoped to `options.gitBranch` (the git
 *                    branch that Preview env is wired to). That git branch is
 *                    picked explicitly at setup and need NOT match the capy
 *                    branch name or the branch you're checked out on — e.g.
 *                    sitting on git `main` with capy branch `development`, you
 *                    can still push to the Preview env for git `development`.
 *                    Required for preview targets — deployCommand heals
 *                    targets saved before `options.gitBranch` existed by
 *                    prompting once and persisting.
 *
 * API MODE (CAP-696): a target whose options carry a `projectId` skips the
 * `vercel` binary, the CLI login and `.vercel/project.json` entirely and talks
 * to Vercel's REST API with the token in the org system store
 * (`_TARGET_VERCEL_TOKEN`) — see `../vercelTargetApi.ts`. Targets without a
 * `projectId` take the CLI path above, unchanged.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'fs';
import { spawnSync, spawn } from 'child_process';
import { text as streamText } from 'stream/consumers';
import { homedir } from 'os';
import { basename, join } from 'path';
import inquirer from 'inquirer';
import { searchableSelectQuestion } from '../../ui/searchPrompts';
import { sortedCopy } from '../dokployApi';
import {
  AdapterCallContext,
  DeployAdapter,
  DeployContext,
  DeployResult,
  DeployStep,
  DetectedDefaults,
  PreflightResult,
  TargetConfig,
} from '../adapter';
import { ERROR_CODES } from '../../types/index';
import {
  ApplyResult,
  FetchLike,
  GetVercelStoreSecret,
  ResolveVercelTokenResult,
  VarPlan,
  VercelApiOptions,
  VercelClient,
  applyPlans,
  asKnownErrorCode,
  checkVercelTarget,
  createVercelClient,
  describeScope,
  describeVercelFailure,
  describeVercelTokenProblem,
  dryRunSummary,
  failureOf,
  getVercelTargetSecretFromStore,
  isVercelApiMode,
  parseVercelApiOptions,
  planAll,
  plansReplacingSensitive,
  resolveEnvScope,
  sensitiveReplacements,
  resolveVercelTargetToken,
  sortedNames,
  verifyApplied,
  vercelTargetKeyHelp,
  vercelTargetTokenProblemHelp,
} from '../vercelTargetApi';

type VercelEnv = 'production' | 'preview';

const KEPT_LABEL = 'kept Vercel value'; // COPY-FLAG

/**
 * The target vars that have no value in Capy yet (placeholders): never written, so Vercel keeps its own.
 * A name that does have a value in the decrypted env is not one.
 */
function keptNames(config: TargetConfig, ctx: Pick<DeployContext, 'placeholders' | 'env'>): readonly string[] {
  const placeholders = ctx.placeholders ?? [];
  return config.vars.filter((name) => placeholders.includes(name) && !(name in ctx.env));
}

/** The step that names what was left alone, or none. */
function keptSteps(kept: readonly string[]): readonly DeployStep[] {
  if (kept.length === 0) return [];
  // COPY-FLAG: names only, never a value.
  return [{ label: KEPT_LABEL, status: 'skip', detail: `kept Vercel's value (no value in Capy yet): ${sortedNames(kept).join(', ')}` }];
}

interface VercelOptions {
  /** Directory holding the Vercel app (package.json / .vercel). Relative to root. */
  projectDir: string;
  /** Which Vercel environment these vars target. */
  vercelEnv?: VercelEnv;
  /**
   * For `vercelEnv: 'preview'` only — the GIT branch the Vercel Preview env is
   * wired to (what `vercel env add … preview <gitBranch>` scopes the value to).
   * This is a git branch Vercel knows about, NOT a capy branch name. Required:
   * preflight rejects preview targets without it, and deployCommand prompts to
   * backfill targets saved before this field existed.
   */
  gitBranch?: string;
}

/**
 * Upsert one env var into Vercel via the CLI. Value goes over stdin (never argv,
 * so it can't leak into the process list). `--force` overwrites an existing
 * value; preview vars are scoped to `gitBranch`.
 */
function setVercelEnv(
  name: string,
  value: string,
  vercelEnv: VercelEnv,
  gitBranch: string | undefined,
  cwd: string,
): { ok: boolean; error?: string } {
  const args = [
    'env',
    'add',
    name,
    vercelEnv,
    ...(vercelEnv === 'preview' && gitBranch ? [gitBranch] : []),
    '--force',
    '--yes',
    '--cwd',
    cwd,
  ];
  const r = spawnSync('vercel', args, { input: value, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8' });
  if (r.status !== 0) {
    return { ok: false, error: extractVercelError(r.stderr, r.stdout) };
  }
  return { ok: true };
}

/**
 * Pull the meaningful line out of vercel CLI output. The last line is often
 * noise — e.g. the bottom border of the "Update available!" box — so prefer
 * an explicit Error line, then fall back to the last line that isn't box
 * drawing or blank.
 */
function extractVercelError(stderr: string, stdout: string): string {
  const lines = `${stderr}\n${stdout}`
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^[╭╰│─╮╯\s]+$/.test(l));
  const errLine = lines.find((l) => /error/i.test(l));
  return errLine ?? lines[lines.length - 1] ?? 'vercel env add failed';
}

function readPackageJson(dir: string): any | null {
  const p = join(dir, 'package.json');
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

/** Walk likely subdirs for either `.vercel/project.json` or a Next/Vite app. */
function findProjectDir(cwd: string): string | null {
  const candidates = [cwd, join(cwd, 'web'), join(cwd, 'app'), join(cwd, 'frontend'), join(cwd, 'apps/web')];
  // Prefer dirs already linked to Vercel.
  for (const c of candidates) {
    if (existsSync(join(c, '.vercel', 'project.json'))) return c;
  }
  // Fallback: any package.json with a build or deploy script.
  for (const c of candidates) {
    const pkg = readPackageJson(c);
    if (pkg && (pkg.scripts?.build || pkg.scripts?.deploy)) return c;
  }
  return null;
}

function readVercelProjectId(dir: string): { projectId?: string; orgId?: string } {
  const p = join(dir, '.vercel', 'project.json');
  if (!existsSync(p)) return {};
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'));
    return { projectId: raw.projectId, orgId: raw.orgId };
  } catch {
    return {};
  }
}

function spawnAsync(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = new Promise<number>((done) => child.on('close', (code) => done(code ?? 1)));
    void Promise.all([streamText(child.stdout), streamText(child.stderr), closed]).then(
      ([stdout, stderr, code]) => resolve({ stdout, stderr, code }),
    );
  });
}

// ── Link by project picker ──────────────────────────────────────────────────
// Instead of handing the user off to `vercel link`'s own wizard, ask which
// Vercel project this is and write `.vercel/project.json` ourselves — that
// file is the entirety of what `vercel link` produces. Project lists come from
// the Vercel REST API using the login token the `vercel` CLI already saved.

/**
 * The CLI's login token: VERCEL_TOKEN env first, then auth.json from the
 * CLI's data dirs (current platform-native location, then the legacy
 * ~/.vercel one). Null when the user has never run `vercel login`.
 */
function readVercelCliToken(): string | null {
  if (process.env.VERCEL_TOKEN) return process.env.VERCEL_TOKEN;
  const home = homedir();
  const xdgData = process.env.XDG_DATA_HOME ?? join(home, '.local', 'share');
  const candidates = [
    join(home, 'Library', 'Application Support', 'com.vercel.cli', 'auth.json'),
    join(xdgData, 'com.vercel.cli', 'auth.json'),
    join(home, '.vercel', 'auth.json'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8'));
      if (typeof raw.token === 'string' && raw.token) return raw.token;
    } catch {
      // unreadable — try the next location
    }
  }
  return null;
}

async function vercelApi(token: string, path: string): Promise<any> {
  const res = await fetch(`https://api.vercel.com${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Vercel API ${path.split('?')[0]} → HTTP ${res.status}`);
  }
  return res.json();
}

export interface PickableProject {
  projectId: string;
  projectName: string;
  /** Personal account uid or team id — what project.json calls orgId. */
  orgId: string;
  scopeLabel: string;
}

/** Every project visible to the token, across the personal scope and all teams. */
async function listAllVercelProjects(token: string): Promise<PickableProject[]> {
  const [userRes, teamsRes] = await Promise.all([
    vercelApi(token, '/v2/user'),
    vercelApi(token, '/v2/teams?limit=100'),
  ]);
  const user = userRes.user ?? userRes;
  const personalId: string = user.uid ?? user.id;
  const teams: Array<{ id: string; slug?: string; name?: string }> =
    teamsRes.teams ?? [];

  const scopes = [
    { orgId: personalId, teamId: undefined as string | undefined, label: user.username ?? 'personal' },
    ...teams.map((t) => ({ orgId: t.id, teamId: t.id, label: t.slug ?? t.name ?? t.id })),
  ];
  const perScope = await Promise.all(
    scopes.map(async (s) => {
      const q = s.teamId ? `?limit=100&teamId=${s.teamId}` : '?limit=100';
      const res = await vercelApi(token, `/v9/projects${q}`);
      const projects: Array<{ id: string; name: string }> = res.projects ?? [];
      return projects.map((p) => ({
        projectId: p.id,
        projectName: p.name,
        orgId: s.orgId,
        scopeLabel: s.label,
      }));
    }),
  );
  return perScope.flat();
}

/** What `vercel link` leaves behind: project.json + a .gitignore entry. */
function writeVercelLink(projectDir: string, p: PickableProject): void {
  const dir = join(projectDir, '.vercel');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'project.json'),
    JSON.stringify(
      { projectId: p.projectId, orgId: p.orgId, projectName: p.projectName },
      null,
      2,
    ) + '\n',
  );
  const gi = join(projectDir, '.gitignore');
  if (existsSync(gi)) {
    const lines = readFileSync(gi, 'utf-8').split('\n');
    if (!lines.some((l) => l.trim() === '.vercel' || l.trim() === '.vercel/')) {
      appendFileSync(gi, '\n.vercel\n');
    }
  }
}

/**
 * Ask which Vercel project this is and link it.
 *
 * REPORTS WHY IT COULD NOT, rather than a bare false. The caller used to
 * escalate every failure to `vercel link`, whose wizard offers to pull the
 * project's environment variables down into `.env.local` — the one thing capy
 * must not let happen, since it manages those and a pull mixes sources of
 * truth. Only two of the four failures actually need that wizard, so the
 * others no longer reach it.
 */
type PickerOutcome =
  | { kind: 'linked' }
  /** No saved Vercel credential. `vercel link` cannot help: it needs one too. */
  | { kind: 'no-token' }
  /** The API refused or was unreachable. Transient, and `vercel link` hits the same API. */
  | { kind: 'api-error'; detail: string }
  /** Nothing to pick. Creating a project is `vercel link`'s job, not ours. */
  | { kind: 'no-projects' }
  /** The user asked for the wizard. */
  | { kind: 'declined' };

/** The project list, or the picker outcome that explains why there isn't one. */
async function tryListVercelProjects(
  token: string,
): Promise<{ readonly projects: PickableProject[] } | { readonly outcome: PickerOutcome }> {
  try {
    return { projects: await listAllVercelProjects(token) };
  } catch (e) {
    return { outcome: { kind: 'api-error', detail: e instanceof Error ? e.message : String(e) } };
  }
}

/** Best guess first (a project named like the directory it lives in), then by name. The input is not changed. */
export function orderProjectsForPicker<T extends { readonly projectName: string }>(
  projects: readonly T[],
  dirName: string,
): T[] {
  return sortedCopy(projects, (a, b) => {
    const aMatch = a.projectName === dirName;
    const bMatch = b.projectName === dirName;
    if (aMatch !== bMatch) return aMatch ? -1 : 1;
    return a.projectName.localeCompare(b.projectName);
  });
}

/** The Vercel project picker's question: type-to-filter over `scope/project` rows plus the "None of these" row. */
export function vercelProjectQuestion(projects: readonly PickableProject[]): any {
  return searchableSelectQuestion<PickableProject | null>({
    name: 'picked',
    message: 'Which Vercel project is this?',
    choices: [
      ...projects.map((p) => ({ name: `${p.scopeLabel}/${p.projectName}`, value: p })),
      { name: 'None of these — run `vercel link` instead', value: null },
    ],
  });
}

async function linkByProjectPicker(projectDir: string): Promise<PickerOutcome> {
  const token = readVercelCliToken();
  if (!token) return { kind: 'no-token' };

  const listed = await tryListVercelProjects(token);
  if ('outcome' in listed) return listed.outcome;
  const projects = orderProjectsForPicker(listed.projects, basename(projectDir));
  if (projects.length === 0) return { kind: 'no-projects' };

  process.stdout.write(
    '\n\x1b[33m▸ This directory is not linked to a Vercel project yet.\x1b[0m\n',
  );
  const ans: { picked: PickableProject | null } = (await inquirer.prompt([
    vercelProjectQuestion(projects),
  ])) as any;
  if (!ans.picked) return { kind: 'declined' };

  writeVercelLink(projectDir, ans.picked);
  process.stdout.write(
    `\x1b[32m✓\x1b[0m linked ${ans.picked.scopeLabel}/${ans.picked.projectName} ` +
      `\x1b[90m(.vercel/project.json)\x1b[0m\n`,
  );
  return { kind: 'linked' };
}

/**
 * Runs `vercel link` interactively so the user can pick scope + project.
 *
 * LAST RESORT, AND ONLY FOR CREATING A PROJECT. Everything else is handled by
 * `linkByProjectPicker`, which writes `.vercel/project.json` itself. This path
 * exists because creating a Vercel project is the one thing the picker cannot
 * do, and it is reached only when the account has no projects or the user
 * explicitly asked for the wizard.
 *
 * Stdio is inherited because vercel's pickers are arrow-key lists needing a
 * raw TTY on stdin — we cannot both drive them and let the user navigate
 * without a PTY. Which is also why the env-var question below can only be
 * answered by the person at the keyboard, and has to be asked of them clearly.
 */
async function runVercelLink(projectDir: string): Promise<boolean> {
  // ANSI: 33 = yellow, 90 = grey, 0 = reset.
  process.stdout.write(
    '\n\x1b[33m▸ Project not linked to Vercel. Running `vercel link`…\x1b[0m\n',
  );
  process.stdout.write(
    '\x1b[90m  If it offers to download Environment Variables, answer N —\x1b[0m\n',
  );
  process.stdout.write(
    '\x1b[90m  capy manages those, and pulling them would mix sources.\x1b[0m\n\n',
  );
  return new Promise((resolve) => {
    const child = spawn('vercel', ['link'], {
      cwd: projectDir,
      stdio: 'inherit',
    });
    child.on('close', (code) => resolve(code === 0));
    child.on('error', () => resolve(false));
  });
}

// ── CLI mode (legacy: the `vercel` binary + .vercel/project.json) ──────────

async function legacyPreflight(config: TargetConfig, ctx: { cwd: string }): Promise<PreflightResult> {
  // CI-only: no vendor checks at all (no vercel binary, project linkage, or
  // login) — the build runs in the user's CI when the deploy PR merges. We
  // only validate that the config is coherent and there's something to ship.
  const opts = config.options as Partial<VercelOptions>;
  if (!opts.projectDir) {
    return {
      ok: false,
      reason: 'vercel target missing projectDir',
      hint: `Run \`capy deploy --edit ${config.name}\` to fix.`,
    };
  }
  const projectDir = join(ctx.cwd, opts.projectDir);
  if (!existsSync(projectDir)) {
    return {
      ok: false,
      reason: `project directory ${opts.projectDir} not found`,
    };
  }
  if (config.vars.length === 0) {
    return {
      ok: false,
      reason: 'vercel target has no vars to push',
      hint: 'Re-run with `--edit` and select at least one var.',
    };
  }
  if (opts.vercelEnv !== 'production' && opts.vercelEnv !== 'preview') {
    return {
      ok: false,
      reason: `vercel target missing vercelEnv (got ${JSON.stringify(opts.vercelEnv)})`,
      hint: `Set options.vercelEnv to "production" or "preview" (run \`capy deploy --edit ${config.name}\`).`,
    };
  }
  if (opts.vercelEnv === 'preview' && !opts.gitBranch) {
    return {
      ok: false,
      reason: 'vercel preview target missing options.gitBranch',
      hint:
        `Preview env vars are scoped to a GIT branch Vercel knows about ` +
        `(not a capy branch). Run \`capy deploy --edit ${config.name}\` to pick one.`,
    };
  }
  // Linkage: either .vercel/project.json exists OR VERCEL_PROJECT_ID +
  // VERCEL_ORG_ID are in env (CI). Either is sufficient. If neither holds
  // AND we're sitting at an interactive TTY, auto-run `vercel link` so the
  // user doesn't have to break flow. In CI/non-TTY we keep the original
  // hard fail with the install hint.
  const alreadyLinked = readVercelProjectId(projectDir);
  const hasEnvIds =
    !!process.env.VERCEL_PROJECT_ID && !!process.env.VERCEL_ORG_ID;
  if (alreadyLinked.projectId || hasEnvIds) return { ok: true };

  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
  if (!interactive) {
    return {
      ok: false,
      reason: `${opts.projectDir} is not linked to a Vercel project`,
      hint:
        `Link the project once:\n` +
        `  cd ${opts.projectDir} && vercel link\n` +
        `Or in CI, set VERCEL_PROJECT_ID + VERCEL_ORG_ID + VERCEL_TOKEN.`,
    };
  }
  // List the user's Vercel projects and ask which one this is, writing
  // .vercel/project.json directly — the whole of what linking produces.
  //
  // `vercel link` is reached only where it can do something this cannot:
  // create a project. Its wizard offers to pull the project's environment
  // variables into `.env.local`, and capy owns those, so escalating every
  // failure to it — which is what this used to do — risked that pull for
  // reasons the wizard could not have fixed anyway. A missing credential
  // and a failing API break `vercel link` in exactly the same way.
  const picked = await linkByProjectPicker(projectDir);
  if (picked.kind === 'no-token') {
    return {
      ok: false,
      reason: 'not signed in to Vercel',
      hint:
        `Sign in once, then re-run:\n` +
        `  vercel login\n` +
        `Or set VERCEL_TOKEN in the environment.`,
    };
  }
  if (picked.kind === 'api-error') {
    return {
      ok: false,
      reason: `could not list your Vercel projects (${picked.detail})`,
      hint:
        `Usually transient — re-run. If it persists, your saved Vercel\n` +
        `credential may have expired: vercel login`,
    };
  }
  // Nothing to pick, or the user asked for the wizard. Creating a project
  // is the one thing the picker cannot do.
  const linkOk = picked.kind === 'linked' || (await runVercelLink(projectDir));
  if (!linkOk) {
    return {
      ok: false,
      reason: 'vercel link did not complete',
      hint: `Re-run, or link manually: cd ${opts.projectDir} && vercel link`,
    };
  }
  if (!readVercelProjectId(projectDir).projectId) {
    return {
      ok: false,
      reason: `${opts.projectDir} is still not linked after vercel link`,
      hint: `Try again: cd ${opts.projectDir} && vercel link`,
    };
  }
  return { ok: true };
}

async function legacyDeploy(config: TargetConfig, ctx: DeployContext): Promise<DeployResult> {
  const opts = config.options as Partial<VercelOptions>;
  const vercelEnv = opts.vercelEnv as VercelEnv;
  // Preview scope = the git branch the Preview env is wired to. Always the
  // explicit per-target option — preflight rejects preview targets without
  // it, because the old fallback (the capy branch name) is not a git branch
  // and made `vercel env add` fail with "Branch not found".
  const gitBranch = vercelEnv === 'preview' ? opts.gitBranch : undefined;
  const projectDir = join(ctx.cwd, opts.projectDir ?? '.');
  const scope = vercelEnv === 'preview' ? `preview · branch=${gitBranch}` : 'production';

  // A var with no value in Capy yet is left alone: Vercel keeps its own. (This path cannot read what Vercel holds,
  // so it cannot tell a sensitive value from another: the replace confirmation is API mode only.)
  const kept = keptNames(config, ctx);
  const pushNames = config.vars.filter((name) => !kept.includes(name));

  if (ctx.dryRun) {
    return {
      ok: true,
      steps: [
        {
          label: 'set Vercel env',
          status: 'skip',
          detail: `dry-run — would push ${pushNames.length} var(s) to ${scope}${ctx.manualRelease ? '' : ', then open the deploy PR'}`,
        },
        ...keptSteps(kept),
      ],
      ...(kept.length > 0 ? { skipped: kept } : {}),
    };
  }

  // Push each declared var as a plaintext Vercel Environment Variable, scoped
  // to the chosen Vercel env. Filter the decrypted branch env to the declared
  // names; fail loudly if any are missing rather than pushing a partial set.
  const filtered: ReadonlyArray<readonly [string, string]> = pushNames
    .filter((name) => name in ctx.env)
    .map((name) => [name, ctx.env[name]] as const);
  const missing = pushNames.filter((name) => !(name in ctx.env));
  if (missing.length > 0) {
    return {
      ok: false,
      steps: [
        {
          label: 'set Vercel env',
          status: 'fail',
          detail: `missing in branch ${config.branch}: ${missing.join(', ')}`,
        },
      ],
    };
  }

  const failed = filtered
    .map(([name, value]) => ({ name, r: setVercelEnv(name, value, vercelEnv, gitBranch, projectDir) }))
    .filter((x) => !x.r.ok)
    .map((x) => `${x.name} (${x.r.error})`);

  if (failed.length > 0) {
    return {
      ok: false,
      steps: [
        {
          label: 'set Vercel env',
          status: 'fail',
          detail: `${scope}: ${failed.join(', ')}`,
        },
      ],
    };
  }
  // Code ships via the keep.lock PR (opened by deployCommand); Vercel's git
  // CI builds on merge and reads these env vars natively — no `capy run`.
  return {
    ok: true,
    steps: [
      {
        label: 'set Vercel env',
        status: 'ok',
        detail: `${filtered.length} var(s) pushed to ${scope}`,
      },
      ...keptSteps(kept),
      {
        label: 'vercel build + deploy',
        status: 'skip',
        detail: ctx.manualRelease ? 'Redeploy in Vercel to apply the updated settings.' : 'CI mode — Vercel builds and deploys when the deploy PR merges',
      },
    ],
    ...(kept.length > 0 ? { skipped: kept } : {}),
  };
}

// ── API mode (CAP-696) ─────────────────────────────────────────────────────

export interface VercelAdapterDeps {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  env?: Record<string, string | undefined>;
  /** Reads the org system store. Defaults to a getter that never touches it (env-only), so tests and bare callers stay offline. */
  getTargetSecret?: GetVercelStoreSecret;
}

const SET_ENV_LABEL = 'set Vercel env';
const SENSITIVE_LABEL = 'replace sensitive value'; // COPY-FLAG

/**
 * The refusal (a failed step) when a plan would replace, for the first time for this target, a value Vercel holds as
 * sensitive and nobody said yes: `--replace-sensitive`, or a person at a terminal. `undefined` when it may go on.
 * Capy cannot read such a value, so it cannot know whether the one it holds differs. Nothing has been written yet.
 */
async function sensitiveReplaceRefusal(plans: readonly VarPlan[], ctx: DeployContext): Promise<DeployStep | undefined> {
  const delivered = ctx.sensitiveReplace?.delivered ?? [];
  const names = plansReplacingSensitive(plans).filter((name) => !delivered.includes(name));
  if (names.length === 0 || ctx.sensitiveReplace?.allowed === true) return undefined;
  const ask = ctx.sensitiveReplace?.ask;
  if (ask !== undefined && (await ask(names))) return undefined;
  return {
    label: SENSITIVE_LABEL,
    status: 'fail',
    code: ERROR_CODES.VERCEL_SENSITIVE_REPLACE_UNCONFIRMED,
    // COPY-FLAG: names only.
    detail:
      ask === undefined
        ? `would replace a sensitive value in Vercel, not confirmed: ${sortedNames(names).join(', ')}. Pass --replace-sensitive to allow it.`
        : `a sensitive value in Vercel was not replaced (not confirmed): ${sortedNames(names).join(', ')}`,
  };
}
const VERIFY_LABEL = 'verify Vercel env';

/** A rejected token (HTTP 401) or one without access (HTTP 403) says where to get another; any other failure adds nothing. */
function rejectedKeyHelp(code: string, team: string | undefined): { link?: { label: string; url: string }; remedy?: string } {
  if (code === ERROR_CODES.VERCEL_TOKEN_REJECTED) return vercelTargetKeyHelp(team);
  if (code === ERROR_CODES.VERCEL_NO_ACCESS) return vercelTargetTokenProblemHelp();
  return {};
}

function failResult(step: DeployStep): DeployResult {
  return { ok: false, steps: [step] };
}

function countOf(applied: ApplyResult['applied'], outcome: string): number {
  return applied.filter((a) => a.outcome === outcome).length;
}

function writeSummary(applied: ApplyResult['applied']): string {
  return (
    `created ${countOf(applied, 'created')}, updated ${countOf(applied, 'updated')}, ` +
    `split from a shared record ${countOf(applied, 'split')}, unchanged ${countOf(applied, 'unchanged')}`
  );
}

function verifyStep(results: ReadonlyArray<{ name: string; state: string }>): DeployStep {
  const names = (state: string) => sortedNames(results.filter((r) => r.state === state).map((r) => r.name));
  const mismatched = names('mismatch');
  if (mismatched.length > 0) {
    return {
      label: VERIFY_LABEL,
      status: 'fail',
      code: ERROR_CODES.VERCEL_VERIFY_MISMATCH,
      detail: `Vercel holds a different value than was sent for: ${mismatched.join(', ')}`, // COPY-FLAG
    };
  }
  const unverified = names('unverified');
  const verifiedCount = names('verified').length;
  return {
    label: VERIFY_LABEL,
    status: 'ok',
    detail:
      unverified.length > 0
        ? `${verifiedCount} verified; written but not readable back: ${unverified.join(', ')}` // COPY-FLAG
        : `${verifiedCount} verified`, // COPY-FLAG
  };
}

export function createVercelAdapter(deps: VercelAdapterDeps = {}): DeployAdapter {
  const clientDeps = { fetch: deps.fetch, sleep: deps.sleep, now: deps.now };

  /** The Vercel token for one call: the caller's single pre-resolution wins; else resolve here. */
  const resolveToken = (ctx: AdapterCallContext, team?: string): Promise<ResolveVercelTokenResult> =>
    ctx.resolvedVercelToken
      ? Promise.resolve(ctx.resolvedVercelToken)
      : resolveVercelTargetToken({
          env: deps.env ?? process.env,
          interactive: ctx.interactive ?? false,
          orgId: ctx.orgId,
          devMode: ctx.devMode,
          getSecret: deps.getTargetSecret,
          ...(team ? { helpTeam: team } : {}),
        });

  const clientFor = (token: string, opts: VercelApiOptions): VercelClient =>
    createVercelClient(token, opts.projectId, opts.teamId, { ...clientDeps, ...(opts.teamSlug ? { teamSlug: opts.teamSlug } : {}) });

  async function apiPreflight(config: TargetConfig, ctx: { cwd: string } & AdapterCallContext): Promise<PreflightResult> {
    const parsed = parseVercelApiOptions(config.options);
    if (!parsed.ok) {
      return { ok: false, reason: parsed.reason, hint: parsed.hint, code: ERROR_CODES.VERCEL_OPTIONS_INVALID };
    }
    if (config.vars.length === 0) {
      return {
        ok: false,
        reason: 'vercel target has no vars to push',
        hint: 'Re-run with `--edit` and select at least one var.',
      };
    }
    const token = await resolveToken(ctx, parsed.options.teamSlug);
    if (!token.ok) {
      const { reason, hint } = describeVercelTokenProblem(token.code);
      return { ok: false, reason, hint, code: asKnownErrorCode(token.code), ...vercelTargetKeyHelp(parsed.options.teamSlug) };
    }
    const checked = await checkVercelTarget(clientFor(token.value, parsed.options), parsed.options);
    if (!checked.ok) {
      return { ok: false, ...describeVercelFailure(checked.code, checked.status, parsed.options.teamSlug), code: checked.code };
    }
    return { ok: true };
  }

  async function apiDryRun(config: TargetConfig, ctx: DeployContext, opts: VercelApiOptions): Promise<DeployResult> {
    // Reads only — a dry run makes no write call of any kind.
    const token = await resolveToken(ctx, opts.teamSlug);
    if (!token.ok) {
      const { reason } = describeVercelTokenProblem(token.code);
      return failResult({ label: 'vercel auth', status: 'fail', detail: reason, code: asKnownErrorCode(token.code), ...vercelTargetKeyHelp(opts.teamSlug) });
    }
    const client = clientFor(token.value, opts);
    const scope = await resolveEnvScope(client, opts);
    if (!scope.ok) {
      return failResult({ label: SET_ENV_LABEL, status: 'fail', code: scope.code, detail: describeVercelFailure(scope.code, scope.status).reason, ...rejectedKeyHelp(scope.code, opts.teamSlug) });
    }
    const listed = await client.listEnvs().then(
      (records) => ({ ok: true as const, records }),
      (err) => failureOf(err),
    );
    if (!listed.ok) {
      return failResult({ label: SET_ENV_LABEL, status: 'fail', code: listed.code, detail: describeVercelFailure(listed.code, listed.status).reason, ...rejectedKeyHelp(listed.code, opts.teamSlug) });
    }
    const kept = keptNames(config, ctx);
    const pushNames = config.vars.filter((name) => !kept.includes(name));
    const plan = dryRunSummary(pushNames, listed.records, scope.scope);
    const names = (xs: readonly string[]) => (xs.length > 0 ? ` [${sortedNames(xs).join(', ')}]` : '');
    // The first replacement of a value Vercel holds as sensitive asks (unless this target delivered the name before).
    const delivered = ctx.sensitiveReplace?.delivered ?? [];
    const needsConfirmation = sensitiveReplacements(pushNames, listed.records, scope.scope).filter((name) => !delivered.includes(name));
    return {
      ok: true,
      steps: [
        {
          label: SET_ENV_LABEL,
          status: 'skip',
          // COPY-FLAG: names and counts only.
          detail:
            `dry-run — would push ${pushNames.length} var(s) to ${describeScope(scope.scope)}: ` +
            `create ${plan.create.length}${names(plan.create)}, ` +
            `update ${plan.update.length}${names(plan.update)}, ` +
            `split from a shared record ${plan.split.length}${names(plan.split)}${ctx.manualRelease ? '' : '; then open the deploy PR'}`,
        },
        ...keptSteps(kept),
        ...(needsConfirmation.length > 0
          ? [
              {
                label: SENSITIVE_LABEL,
                status: 'skip' as const,
                // COPY-FLAG: names only.
                detail: `would replace a sensitive value (needs confirmation): ${sortedNames(needsConfirmation).join(', ')}`,
              },
            ]
          : []),
      ],
      ...(kept.length > 0 ? { skipped: kept } : {}),
    };
  }

  async function apiDeploy(config: TargetConfig, ctx: DeployContext): Promise<DeployResult> {
    const parsed = parseVercelApiOptions(config.options);
    if (!parsed.ok) {
      return failResult({ label: SET_ENV_LABEL, status: 'fail', code: ERROR_CODES.VERCEL_OPTIONS_INVALID, detail: parsed.reason });
    }
    if (ctx.dryRun) return apiDryRun(config, ctx, parsed.options);

    // A var with no value in Capy yet is never written: Vercel keeps its own value. It is not "missing".
    const kept = keptNames(config, ctx);
    const pushNames = config.vars.filter((name) => !kept.includes(name));
    if (pushNames.length === 0) {
      // Nothing to write, so nothing is asked of Vercel at all.
      return { ok: true, steps: [...keptSteps(kept)], skipped: kept };
    }
    const missing = pushNames.filter((name) => !(name in ctx.env));
    if (missing.length > 0) {
      return failResult({
        label: SET_ENV_LABEL,
        status: 'fail',
        detail: `missing in branch ${config.branch}: ${missing.join(', ')}`,
      });
    }
    const token = await resolveToken(ctx, parsed.options.teamSlug);
    if (!token.ok) {
      const { reason } = describeVercelTokenProblem(token.code);
      return failResult({ label: 'vercel auth', status: 'fail', detail: reason, code: asKnownErrorCode(token.code), ...vercelTargetKeyHelp(parsed.options.teamSlug) });
    }
    const client = clientFor(token.value, parsed.options);
    const scope = await resolveEnvScope(client, parsed.options);
    if (!scope.ok) {
      return failResult({ label: SET_ENV_LABEL, status: 'fail', code: scope.code, detail: describeVercelFailure(scope.code, scope.status).reason, ...rejectedKeyHelp(scope.code, parsed.options.teamSlug) });
    }
    const where = describeScope(scope.scope);
    const listed = await client.listEnvs().then(
      (records) => ({ ok: true as const, records }),
      (err) => failureOf(err),
    );
    if (!listed.ok) {
      return failResult({ label: SET_ENV_LABEL, status: 'fail', code: listed.code, detail: describeVercelFailure(listed.code, listed.status).reason, ...rejectedKeyHelp(listed.code, parsed.options.teamSlug) });
    }

    const pairs = pushNames.map((name) => [name, ctx.env[name]] as const);
    const plans: readonly VarPlan[] = planAll(pairs, listed.records, scope.scope);

    // Replacing a value Vercel holds as sensitive: the first time for this target needs a yes, before anything is written.
    const refused = await sensitiveReplaceRefusal(plans, ctx);
    if (refused) return failResult(refused);

    const applied = await applyPlans(client, plans, scope.scope);
    if (!applied.ok) {
      return failResult({
        label: SET_ENV_LABEL,
        status: 'fail',
        code: applied.code,
        // COPY-FLAG: names and counts only — never a value.
        detail: `${where}: stopped at ${applied.name} (${describeVercelFailure(applied.code, applied.status).reason}); ${applied.applied.length} var(s) written before it`,
      });
    }

    const verified = await verifyApplied(client, applied.applied, ctx.env);
    const writeStep: DeployStep = {
      label: SET_ENV_LABEL,
      status: 'ok',
      detail: `${pushNames.length} var(s) pushed to ${where} (${writeSummary(applied.applied)})`,
    };
    if (!verified.ok) {
      return {
        ok: false,
        steps: [
          writeStep,
          { label: VERIFY_LABEL, status: 'fail', code: verified.code, detail: describeVercelFailure(verified.code, verified.status).reason },
        ],
      };
    }
    const vStep = verifyStep(verified.results);
    const buildStep: DeployStep = {
      label: 'vercel build + deploy',
      status: 'skip',
      detail: ctx.manualRelease ? 'Redeploy in Vercel to apply the updated settings.' : 'CI mode — Vercel builds and deploys when the deploy PR merges',
    };
    return vStep.status === 'fail'
      ? { ok: false, steps: [writeStep, vStep] }
      : { ok: true, steps: [writeStep, ...keptSteps(kept), vStep, buildStep], ...(kept.length > 0 ? { skipped: kept } : {}) };
  }

  return {
    id: 'vercel',
    setup: async ({ existingOpts, orgId, readOnly }) =>
      (await import('../vercelSetup')).resolveVercelSetup(existingOpts, orgId, { readOnly }),
    repair: async (cwd, target, unattended) =>
      (await import('./vercelPrompts')).repairPreview(cwd, target, unattended),
    confirmSensitive: async names => (await import('./vercelPrompts')).askToReplaceSensitive(names),
    resolveAccess: async (adapter, target, ctx) => ({
      resolvedVercelToken: await (await import('../vercelTokenOnce')).resolveVercelTokenOnce(
        adapter, target, ctx.orgId, ctx.devMode, ctx.interactive === true,
      ),
    }),
    deliveryRef: opts => isVercelApiMode(opts) ? {
      projectId: String(opts.projectId),
      ...(typeof opts.customEnvironmentId === 'string' && opts.customEnvironmentId ? { envId: opts.customEnvironmentId } : {}),
    } : undefined,
    describeDelivery: t => {
      const mode = t.mode ?? 'direct';
      const venv = (t.options as { vercelEnv?: string } | undefined)?.vercelEnv;
      const scope =
        venv === 'preview' ? `preview · branch=${t.branch}` : venv === 'production' ? 'production' : (venv ?? '?');
      const prBit =
        mode === 'ci' ? ` + open deploy PR${t.gitBaseBranch ? ` against ${t.gitBaseBranch}` : ''}` : '';
      return `push _SECRETS_BLOB + _DEPLOY_KEY to Vercel ${scope}${prBit}`;
    },
    label: 'Vercel',
    description: 'Pushes plaintext env vars; opens a pull request that Vercel CI deploys on merge',
    // Vercel's env store is consumed at both build and runtime, so we treat it
    // as runtime ("push to Vercel") for picker copy, but pre-select ALL vars via
    // presumeVars below — public-prefixed ones still get inlined by Vercel itself.
    varKind: 'runtime',
    // CI-only for CODE: capy never runs `vercel deploy`. The deploy PR is the
    // deploy signal; Vercel's git integration builds and ships when it merges.
    // (CLI mode uses the `vercel` CLI here, but only to set env vars, not to deploy.)
    defaultMode: 'ci',
    ciOnly: true,
    // Pre-check every var: Vercel's single env store holds both build-time public
    // vars (Vercel inlines them into the bundle by prefix) and runtime secrets.
    presumeVars: (cls) => sortedNames([...cls.buildTime, ...cls.runtime]),
    requires: {
      // CLI mode pushes the env vars via the vercel CLI. API-mode targets (a
      // `projectId` in options) never spawn it — nothing in the deploy flow
      // reads this list to refuse a run, so the static declaration is
      // unchanged for existing callers and tests.
      binaries: ['vercel'],
      env: [],
    },

    async detect(cwd: string): Promise<DetectedDefaults> {
      const projectDir = findProjectDir(cwd);
      if (!projectDir) return {};
      const pkg = readPackageJson(projectDir);
      const framework = detectFramework(pkg);
      const rel = projectDir === cwd ? '.' : projectDir.slice(cwd.length + 1);
      return {
        options: { projectDir: rel },
        summary: framework ? `${framework} app in ${rel}` : `app in ${rel}`,
      };
    },

    async preflight(config: TargetConfig, ctx: { cwd: string } & AdapterCallContext): Promise<PreflightResult> {
      return isVercelApiMode(config.options) ? apiPreflight(config, ctx) : legacyPreflight(config, ctx);
    },

    async deploy(config: TargetConfig, ctx: DeployContext): Promise<DeployResult> {
      return isVercelApiMode(config.options) ? apiDeploy(config, ctx) : legacyDeploy(config, ctx);
    },
  };
}

/** The registry's instance: API mode reads the real org system store. */
export const vercelAdapter: DeployAdapter = createVercelAdapter({
  getTargetSecret: getVercelTargetSecretFromStore,
});

function detectFramework(pkg: any): string | null {
  if (!pkg?.dependencies && !pkg?.devDependencies) return null;
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  if (deps.next) return 'Next.js';
  if (deps.astro) return 'Astro';
  if (deps['@sveltejs/kit']) return 'SvelteKit';
  if (deps.vite) return 'Vite';
  if (deps['react-scripts']) return 'CRA';
  return null;
}
