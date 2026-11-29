/**
 * CAP-954 (spec "A shared setup opens a pull request"): when a setup is shared through Git and the folder's origin is
 * on GitHub, the setup commit's files are also opened as a pull request on the repository's default branch.
 *
 * - The GitHub CLI (gh) sign-in is checked before anything is created (`githubSignInState`). A terminal runs gh's own
 *   browser sign-in; an agent gets a `link` elicitation with the one-time code of a sign-in Capy starts in the
 *   background (`startBackgroundSignIn`), and the same setup command waits for it (`waitForSignIn`).
 * - The pull request is built from the local setup commit (HEAD) through the GitHub API, with the person's own gh
 *   login (`openSetupPullRequest`): nothing is pushed or checked out, and the local commit stays as it is, so this
 *   folder keeps working and the merged change meets the local one without a conflict.
 *
 * Never throws: every failure is an outcome the caller reports as a warning with a next step.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGlobalCapyDir } from '../config/globalConfig';
import { SETUP_COPY } from '../core/setupCopy';
import { originRemoteUrl, repoRelPath } from '../deploy/git';
import { createGhApi, parseGithubRemote, spawnGhRunner, type GithubApi, type RepoRef } from '../deploy/githubApi';
import { keepPrErrorMessage, newPrBranchName, openFilesPullRequest, resolveDefaultBase } from '../commands/keepLockPr';
import { ghAuthed, resolveGh } from '../utils/gh';

/** GitHub's device sign-in page, where the person enters gh's one-time code. */
export const GITHUB_DEVICE_URL = 'https://github.com/login/device';
/** How long GitHub keeps a device code (15 minutes). */
const DEVICE_CODE_TTL_MS = 15 * 60 * 1000;
/** How long one setup run waits for the sign-in before it says "still waiting". */
export const SIGN_IN_WAIT_MS = 120 * 1000;
const POLL_MS = 2000;

const GH_LOGIN_ARGS = ['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https'] as const;

/** Where the folder stands for a shared setup's pull request. */
export type GithubSignInState = 'not-github' | 'gh-missing' | 'signed-out' | 'signed-in';

/** The folder's `origin` as a GitHub repository, or null when it has none on github.com. */
export function githubRepoOf(folder: string): RepoRef | null {
  const url = originRemoteUrl(folder);
  return url === null ? null : parseGithubRemote(url);
}

export function githubSignInState(folder: string): GithubSignInState {
  if (githubRepoOf(folder) === null) return 'not-github';
  if (resolveGh() === null) return 'gh-missing';
  return ghAuthed() ? 'signed-in' : 'signed-out';
}

/** Terminal: gh's own interactive sign-in, in this terminal. True when gh is signed in afterwards. */
export function runTerminalSignIn(): boolean {
  const gh = resolveGh();
  if (gh === null) return false;
  spawnSync(gh, [...GH_LOGIN_ARGS], { stdio: 'inherit' });
  return ghAuthed();
}

/** A sign-in gh is running in the background, waiting for the person to enter `code` on GitHub. */
export interface BackgroundSignIn {
  readonly code: string;
  readonly url: string;
  readonly expiresAt: string;
}

interface SignInRecord extends BackgroundSignIn {
  readonly pid: number;
}

function recordPath(): string {
  return join(getGlobalCapyDir(), 'gh-sign-in.json');
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The background sign-in still running from an earlier run, if there is one and its code has not expired. */
export function runningSignIn(now: number = Date.now()): BackgroundSignIn | undefined {
  try {
    const record = JSON.parse(readFileSync(recordPath(), 'utf8')) as SignInRecord;
    if (typeof record.code !== 'string' || typeof record.pid !== 'number') return undefined;
    if (Date.parse(record.expiresAt) <= now || !processAlive(record.pid)) return undefined;
    return { code: record.code, url: record.url, expiresAt: record.expiresAt };
  } catch {
    return undefined;
  }
}

/** gh's non-interactive sign-in prints "First copy your one-time code: ABCD-1234". */
export function oneTimeCodeOf(output: string): string | undefined {
  return /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(output)?.[1];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Starts gh's browser sign-in in the background, detached so it keeps waiting for GitHub after this run exits, and
 * returns its one-time code. A sign-in already running is reused, so a rerun shows the same code. Undefined when gh
 * could not start one.
 */
export async function startBackgroundSignIn(): Promise<BackgroundSignIn | undefined> {
  const running = runningSignIn();
  if (running !== undefined) return running;
  const gh = resolveGh();
  if (gh === null) return undefined;
  try {
    const dir = getGlobalCapyDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = join(dir, 'gh-sign-in.log');
    const fd = openSync(log, 'w', 0o600);
    const child = spawn(gh, [...GH_LOGIN_ARGS], { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
    closeSync(fd);
    child.unref();
    const pid = child.pid;
    if (pid === undefined) return undefined;
    for (let waited = 0; waited < 15_000; waited += 250) {
      const code = oneTimeCodeOf(existsSync(log) ? readFileSync(log, 'utf8') : '');
      if (code !== undefined) {
        const signIn: BackgroundSignIn = { code, url: GITHUB_DEVICE_URL, expiresAt: new Date(Date.now() + DEVICE_CODE_TTL_MS).toISOString() };
        writeFileSync(recordPath(), JSON.stringify({ ...signIn, pid }), { mode: 0o600 });
        return signIn;
      }
      if (!processAlive(pid)) return undefined;
      await sleep(250);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Waits up to `timeoutMs` for gh to be signed in. `stopped`: the background sign-in ended without signing in. */
export async function waitForSignIn(timeoutMs: number = SIGN_IN_WAIT_MS): Promise<'signed-in' | 'waiting' | 'stopped'> {
  if (resolveGh() === null) return 'stopped';
  for (let waited = 0; ; waited += POLL_MS) {
    if (ghAuthed()) return 'signed-in';
    if (runningSignIn() === undefined) return 'stopped';
    if (waited >= timeoutMs) return 'waiting';
    await sleep(POLL_MS);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The pull request
// ---------------------------------------------------------------------------------------------------------------------

/** What a shared setup's pull request came to. Every outcome but `opened` is reported as PULL_REQUEST_NOT_OPENED. */
export type SetupPullRequest =
  | { readonly kind: 'opened'; readonly url: string; readonly base: string; readonly files: readonly string[] }
  | { readonly kind: 'not-github' | 'gh-missing' | 'declined' }
  | { readonly kind: 'already-on-base'; readonly base: string }
  | { readonly kind: 'failed'; readonly code: string; readonly reason: string };

function gitOut(folder: string, args: readonly string[]): string | undefined {
  const r = spawnSync('git', [...args], { cwd: folder, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : undefined;
}

function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines.map((l) => l.replace(/\r$/, ''));
}

/** The .gitignore lines the setup commit (HEAD) added, in order, or none when it did not touch the .gitignore. */
export function addedIgnoreLines(folder: string, ignorePath: string): readonly string[] {
  const touched = gitOut(folder, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', 'HEAD', '--', ignorePath]);
  if (touched === undefined || touched.trim() === '') return [];
  const after = linesOf(gitOut(folder, ['show', `HEAD:${ignorePath}`]) ?? '');
  const before = new Set(linesOf(gitOut(folder, ['show', `HEAD^:${ignorePath}`]) ?? ''));
  const added = after.filter((l) => !before.has(l));
  while (added.length > 0 && added[0].trim() === '') added.shift();
  return added;
}

/** The base branch's .gitignore with Capy's lines added at the end, or undefined when it has them all already. */
export function ignoreForBase(base: string | null, added: readonly string[]): string | undefined {
  const have = new Set(linesOf(base ?? ''));
  if (added.every((l) => l.trim() === '' || have.has(l))) return undefined;
  const head = base === null || base === '' ? '' : base.endsWith('\n') ? `${base}\n` : `${base}\n\n`;
  return `${head}${added.join('\n')}\n`;
}

const realDeps: SetupPullRequestDeps = {
  github: () => {
    const gh = resolveGh();
    return gh === null ? undefined : createGhApi(spawnGhRunner(gh));
  },
  branchName: () => newPrBranchName(undefined, undefined, 'setup'),
};

export interface SetupPullRequestDeps {
  readonly github: () => GithubApi | undefined;
  readonly branchName: () => string;
  /** `git push origin HEAD:refs/heads/<branch>`; true when it worked. */
  readonly push?: (folder: string, branch: string) => boolean;
}

function gitPush(folder: string, branch: string): boolean {
  const r = spawnSync('git', ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { cwd: folder, stdio: 'ignore', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0;
}

/**
 * The setup commit (HEAD) pushed as the pull request's branch, when its parent is the default branch's head on GitHub.
 * Undefined when it is not, or when the push fails: the caller then builds the pull request through the API.
 */
async function pushSetupCommit(folder: string, repo: RepoRef, base: string, github: GithubApi, deps: SetupPullRequestDeps): Promise<SetupPullRequest | undefined> {
  const parent = gitOut(folder, ['rev-parse', '--verify', '--quiet', 'HEAD^'])?.trim();
  if (parent === undefined || parent === '') return undefined;
  const head = await github.getBranchHead(repo, base);
  if (!head.ok || head.value.commitSha !== parent) return undefined;
  const files = (gitOut(folder, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']) ?? '').split('\n').filter((f) => f !== '');
  const branch = deps.branchName();
  if (!(deps.push ?? gitPush)(folder, branch)) return undefined;
  const copy = SETUP_COPY.github;
  const pull = await github.createPull(repo, { title: copy.prTitle, body: copy.prBody(files), head: branch, base });
  return pull.ok
    ? { kind: 'opened', url: pull.value.url, base, files }
    : { kind: 'failed', code: 'KEEP_PR_CREATE_FAILED', reason: keepPrErrorMessage('KEEP_PR_CREATE_FAILED') };
}

/** Opens the setup commit's keep.lock and Capy .gitignore lines as one pull request on the default branch. */
export async function openSetupPullRequest(folder: string, deps: SetupPullRequestDeps = realDeps): Promise<SetupPullRequest> {
  const repo = githubRepoOf(folder);
  if (repo === null) return { kind: 'not-github' };
  const github = deps.github();
  if (github === undefined) return { kind: 'gh-missing' };
  try {
    const keepPath = repoRelPath(folder, 'keep.lock');
    const ignorePath = repoRelPath(folder, '.gitignore');
    const keep = gitOut(folder, ['show', `HEAD:${keepPath}`]);
    if (keep === undefined) return { kind: 'failed', code: 'KEEP_LOCK_NOT_COMMITTED', reason: 'keep.lock is not in the setup commit.' };
    const base = await resolveDefaultBase(github, repo);
    if (!base.ok) return { kind: 'failed', code: base.code, reason: keepPrErrorMessage(base.code) };
    // Vincent (2026-11-29): when the setup commit sits right on top of the remote default branch, that very commit is
    // pushed as the pull request's branch, so the local branch and the merged one are the same history.
    const pushed = await pushSetupCommit(folder, repo, base.base, github, deps);
    if (pushed !== undefined) return pushed;
    const [baseKeep, baseIgnore] = await Promise.all([github.getFile(repo, keepPath, base.base), github.getFile(repo, ignorePath, base.base)]);
    if (!baseKeep.ok || !baseIgnore.ok) return { kind: 'failed', code: 'KEEP_PR_READ_FAILED', reason: keepPrErrorMessage('KEEP_PR_READ_FAILED') };
    const ignore = ignoreForBase(baseIgnore.value, addedIgnoreLines(folder, ignorePath));
    const files = [
      ...(baseKeep.value === keep ? [] : [{ path: keepPath, content: keep }]),
      ...(ignore === undefined ? [] : [{ path: ignorePath, content: ignore }]),
    ];
    if (files.length === 0) return { kind: 'already-on-base', base: base.base };
    const copy = SETUP_COPY.github;
    const pr = await openFilesPullRequest(
      { repo, base: base.base, files, commitMessage: copy.prTitle, title: copy.prTitle, body: copy.prBody(files.map((f) => f.path)) },
      { github, branchName: deps.branchName },
    );
    return pr.ok
      ? { kind: 'opened', url: pr.pr_url, base: pr.base, files: pr.paths }
      : { kind: 'failed', code: pr.code, reason: keepPrErrorMessage(pr.code) };
  } catch {
    return { kind: 'failed', code: 'KEEP_PR_CREATE_FAILED', reason: keepPrErrorMessage('KEEP_PR_CREATE_FAILED') };
  }
}

/** A warning a finished setup carries when no pull request was opened. */
export interface PullRequestWarning {
  readonly code: string;
  readonly message: string;
  readonly next: string;
}

/** The result's `pull_request`, or the warning that says why there is none. */
export function pullRequestReport(pr: SetupPullRequest): { readonly pull_request?: { url: string; base: string; files: readonly string[] }; readonly warning?: PullRequestWarning } {
  const copy = SETUP_COPY.github.notOpened;
  switch (pr.kind) {
    case 'opened':
      return { pull_request: { url: pr.url, base: pr.base, files: pr.files } };
    case 'already-on-base':
      return {};
    case 'gh-missing':
      return { warning: { code: copy.code, message: copy.ghMissing, next: copy.nextGhMissing } };
    case 'not-github':
      return { warning: { code: copy.code, message: copy.notGithub, next: copy.next } };
    case 'declined':
      return { warning: { code: copy.code, message: copy.declined, next: copy.next } };
    case 'failed':
      return { warning: { code: copy.code, message: copy.failed(pr.reason), next: copy.next } };
  }
}

/** The terminal's lines for a shared setup's pull request. */
export function pullRequestLines(pr: SetupPullRequest): readonly string[] {
  if (pr.kind === 'opened') return [SETUP_COPY.github.opened(pr.url)];
  if (pr.kind === 'already-on-base') return [SETUP_COPY.github.notOpened.alreadyOnBase(pr.base)];
  const warning = pullRequestReport(pr).warning;
  return warning === undefined ? [] : [warning.message, warning.next];
}

// ---------------------------------------------------------------------------------------------------------------------
// The step comes last: a marker says a shared setup's pull request is still to open
// ---------------------------------------------------------------------------------------------------------------------

/** `.capy/pending-pr`: a shared setup committed keep.lock and its pull request is still to open. Git-ignored (`/.capy/*`). */
function markerPath(folder: string): string {
  return join(folder, '.capy', 'pending-pr');
}

export function markPullRequestPending(folder: string): void {
  try {
    mkdirSync(join(folder, '.capy'), { recursive: true });
    writeFileSync(markerPath(folder), `${new Date().toISOString()}\n`, { mode: 0o600 });
  } catch {
    // Without the marker the step is not offered again; the setup itself is done.
  }
}

export function pullRequestPending(folder: string): boolean {
  return existsSync(markerPath(folder));
}

export function clearPullRequestPending(folder: string): void {
  try {
    rmSync(markerPath(folder), { force: true });
  } catch {
    // Nothing to clear.
  }
}
