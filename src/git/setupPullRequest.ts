/**
 * CAP-954 (spec "A shared setup opens a pull request"): when a setup is shared through Git and the folder's origin is
 * on GitHub, the setup commit's files are also opened as a pull request on the repository's default branch.
 *
 * - Terminal only (`capy`, interactive). In agent mode the agent commits and opens the pull request itself with its own
 *   Git and GitHub access (`agentGitAction`); Capy runs no git or gh there.
 * - The GitHub CLI (gh) sign-in is checked before anything is created (`githubSignInState`); a terminal runs gh's own
 *   browser sign-in.
 * - The pull request is built from the local setup commit, with the person's own gh login
 *   (`openSetupPullRequest`): that commit itself is pushed as the PR branch when it sits on the default branch's head,
 *   else the same files are written through the GitHub API. Nothing is checked out and the local commit stays as it
 *   is, so this folder keeps working and the merged change meets the local one without a conflict.
 *
 * Never throws: every failure is an outcome the caller reports as a warning with a next step.
 */
import { spawnSync } from 'node:child_process';
import { wrapForBase } from '../core/runScripts';
import { SETUP_COPY } from '../core/setupCopy';
import { originRemoteUrl, repoRelPath } from '../deploy/git';
import { createGhApi, parseGithubRemote, spawnGhRunner, type GithubApi, type RepoRef } from '../deploy/githubApi';
import { CAPY_PR_BRANCH_PREFIX, keepPrErrorMessage, newPrBranchName, openFilesPullRequest, resolveDefaultBase, stackedBase, stackedNote } from '../commands/keepLockPr';
import { ghAuthed, resolveGh } from '../utils/gh';
import { setupCommitCommands } from './setupKeep';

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

// ---------------------------------------------------------------------------------------------------------------------
// The pull request
// ---------------------------------------------------------------------------------------------------------------------

/** What a shared setup's pull request came to. Every outcome but `opened` is reported as PULL_REQUEST_NOT_OPENED. */
export type SetupPullRequest =
  | { readonly kind: 'opened'; readonly url: string; readonly base: string; readonly files: readonly string[] }
  | { readonly kind: 'not-github' | 'gh-missing' | 'declined' | 'signed-out' }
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

/** The .gitignore lines the setup commit (`rev`) added, in order, or none when it did not touch the .gitignore. */
export function addedIgnoreLines(folder: string, ignorePath: string, rev = 'HEAD'): readonly string[] {
  // `ignorePath` is from the repository's top, so the pathspec is too (the command runs in the folder).
  const touched = gitOut(folder, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', rev, '--', `:(top)${ignorePath}`]);
  if (touched === undefined || touched.trim() === '') return [];
  const after = linesOf(gitOut(folder, ['show', `${rev}:${ignorePath}`]) ?? '');
  const before = new Set(linesOf(gitOut(folder, ['show', `${rev}^:${ignorePath}`]) ?? ''));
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
  /** `git push origin <rev>:refs/heads/<branch>`; true when it worked. */
  readonly push?: (folder: string, rev: string, branch: string) => boolean;
}

function gitPush(folder: string, rev: string, branch: string): boolean {
  const r = spawnSync('git', ['push', '--quiet', 'origin', `${rev}:refs/heads/${branch}`], { cwd: folder, stdio: 'ignore', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0;
}

/**
 * The setup commit (`rev`) pushed as the pull request's branch, when its parent is the default branch's head on GitHub.
 * Undefined when it is not, or when the push or the pull request fails: the caller then builds the pull request through
 * the API.
 */
async function pushSetupCommit(folder: string, rev: string, repo: RepoRef, base: string, github: GithubApi, deps: SetupPullRequestDeps): Promise<SetupPullRequest | undefined> {
  const parent = gitOut(folder, ['rev-parse', '--verify', '--quiet', `${rev}^`])?.trim();
  if (parent === undefined || parent === '') return undefined;
  const head = await github.getBranchHead(repo, base);
  if (!head.ok || head.value.commitSha !== parent) return undefined;
  const files = (gitOut(folder, ['diff-tree', '--no-commit-id', '--name-only', '-r', rev]) ?? '').split('\n').filter((f) => f !== '');
  const branch = deps.branchName();
  if (!(deps.push ?? gitPush)(folder, rev, branch)) return undefined;
  const copy = SETUP_COPY.github;
  const body = base.startsWith(CAPY_PR_BRANCH_PREFIX) ? `${copy.prBody(...files)}\n\n${stackedNote(base)}` : copy.prBody(...files);
  const pull = await github.createPull(repo, { title: copy.prTitle, body, head: branch, base });
  return pull.ok ? { kind: 'opened', url: pull.value.url, base, files } : undefined;
}

/** Opens the setup commit's keep.lock and Capy .gitignore lines as one pull request on the default branch. */
export async function openSetupPullRequest(folder: string, rev = 'HEAD', deps: SetupPullRequestDeps = realDeps): Promise<SetupPullRequest> {
  const repo = githubRepoOf(folder);
  if (repo === null) return { kind: 'not-github' };
  const github = deps.github();
  if (github === undefined) return { kind: 'gh-missing' };
  try {
    const keepPath = repoRelPath(folder, 'keep.lock');
    const ignorePath = repoRelPath(folder, '.gitignore');
    const keep = gitOut(folder, ['show', `${rev}:${keepPath}`]);
    if (keep === undefined) return { kind: 'failed', code: 'KEEP_LOCK_NOT_COMMITTED', reason: 'Capy\'s project file is not in the setup commit.' };
    const branchBase = await resolveDefaultBase(github, repo);
    if (!branchBase.ok) return { kind: 'failed', code: branchBase.code, reason: keepPrErrorMessage(branchBase.code) };
    // CAP-955: on top of any open Capy pull request, so the two never conflict over keep.lock.
    const base = { base: await stackedBase(github, repo, branchBase.base) };
    // Vincent (2026-11-29): when the setup commit sits right on top of the remote default branch, that very commit is
    // pushed as the pull request's branch, so the local branch and the merged one are the same history.
    const pushed = await pushSetupCommit(folder, rev, repo, base.base, github, deps);
    if (pushed !== undefined) return pushed;
    // CAP-960: when the setup commit wrapped the scripts in package.json, the base's package.json gets the same wrapping.
    const pkgPath = repoRelPath(folder, 'package.json');
    const pkgTouched = (gitOut(folder, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', rev, '--', `:(top)${pkgPath}`]) ?? '').trim() !== '';
    const [baseKeep, baseIgnore, basePkg] = await Promise.all([
      github.getFile(repo, keepPath, base.base),
      github.getFile(repo, ignorePath, base.base),
      pkgTouched ? github.getFile(repo, pkgPath, base.base) : Promise.resolve({ ok: true as const, value: null }),
    ]);
    if (!baseKeep.ok || !baseIgnore.ok || !basePkg.ok) return { kind: 'failed', code: 'KEEP_PR_READ_FAILED', reason: keepPrErrorMessage('KEEP_PR_READ_FAILED') };
    const ignore = ignoreForBase(baseIgnore.value, addedIgnoreLines(folder, ignorePath, rev));
    const pkg = pkgTouched ? wrapForBase(basePkg.value, gitOut(folder, ['show', `${rev}^:${pkgPath}`]), gitOut(folder, ['show', `${rev}:${pkgPath}`])) : undefined;
    const files = [
      ...(baseKeep.value === keep ? [] : [{ path: keepPath, content: keep }]),
      ...(ignore === undefined ? [] : [{ path: ignorePath, content: ignore }]),
      ...(pkg === undefined ? [] : [{ path: pkgPath, content: pkg }]),
    ];
    if (files.length === 0) return { kind: 'already-on-base', base: base.base };
    const copy = SETUP_COPY.github;
    const pr = await openFilesPullRequest(
      { repo, base: base.base, stack: false, files, commitMessage: copy.prTitle, title: copy.prTitle, body: copy.prBody(...files.map((f) => f.path)) },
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
    case 'signed-out':
      return { warning: { code: copy.code, message: SETUP_COPY.github.signInNotFinished, next: copy.nextSignIn } };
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
// Agent mode: the agent commits and opens the pull request itself
// ---------------------------------------------------------------------------------------------------------------------

/**
 * What an agent driving setup does with a shared setup (Vincent, 2026-11-29: "Most agents have git access directly").
 * Capy has written keep.lock and its .gitignore lines and runs no git or gh: the agent commits `files` with its own Git
 * access and opens `pull_request` from `branch` on `base` with its own GitHub access. `commands` make the same commit
 * from a shell, for an agent without Git tools.
 */
export interface AgentGitAction {
  readonly folder: string;
  readonly files: readonly string[];
  readonly commit_message: string;
  readonly branch: string;
  /** origin's default branch, when this clone knows it. */
  readonly base: string | null;
  /** Null with `--pr no`, or when the folder has no `origin`. */
  readonly pull_request: { readonly title: string; readonly body: string } | null;
  readonly instructions: string;
  readonly commands: readonly string[];
}

/** origin's default branch as this clone knows it (`origin/HEAD`), or null. */
export function originDefaultBranch(folder: string): string | null {
  const ref = gitOut(folder, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])?.trim();
  return ref === undefined || ref === '' ? null : ref.replace(/^origin\//, '');
}

export function agentGitAction(
  folder: string,
  input: { readonly files: readonly string[]; readonly prAnswer?: string },
  deps: { readonly branchName: () => string } = realDeps,
): AgentGitAction {
  const copy = SETUP_COPY.github.agent;
  const withPr = input.prAnswer !== 'no' && originRemoteUrl(folder) !== null;
  return {
    folder,
    files: input.files,
    commit_message: SETUP_COPY.commitFailed.commitMessage,
    branch: deps.branchName(),
    base: originDefaultBranch(folder),
    pull_request: withPr ? { title: SETUP_COPY.github.prTitle, body: SETUP_COPY.github.prBody(...input.files.map((f) => repoRelPath(folder, f))) } : null,
    instructions: withPr ? copy.instructions : copy.instructionsNoPr,
    commands: setupCommitCommands(input.files),
  };
}
