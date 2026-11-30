/**
 * CAP-954: the pull request a shared setup opens carries exactly the setup commit's keep.lock and Capy's .gitignore
 * lines. When the commit sits right on the default branch's head, that very commit is pushed as the PR branch.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addedIgnoreLines, agentGitAction, ignoreForBase, openSetupPullRequest, originDefaultBranch } from '../../src/git/setupPullRequest';
import type { GithubApi } from '../../src/deploy/githubApi';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();

/** A repository on GitHub's acme/web with one commit, then the setup commit on top. */
function repo(): { dir: string; parent: string } {
  const dir = mkdtempSync(join(tmpdir(), 'capy-setup-pr-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', 'git@github.com:acme/web.git');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  git(dir, 'add', '.gitignore');
  git(dir, 'commit', '-q', '-m', 'init');
  const parent = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n# Capy\n!/keep.lock\n');
  writeFileSync(join(dir, 'keep.lock'), '{"project_id":"p_1"}\n');
  git(dir, 'add', 'keep.lock', '.gitignore');
  git(dir, 'commit', '-q', '-m', 'Set up Capy for this project');
  return { dir, parent };
}

function fakeGithub(headSha: string, baseFiles: Record<string, string | null>) {
  const calls: string[] = [];
  const api = {
    getRepo: async () => ({ ok: true, value: { defaultBranch: 'main' } }),
    getBranchHead: async () => ({ ok: true, value: { commitSha: headSha, treeSha: 'tree0' } }),
    getFile: async (_r: unknown, path: string) => ({ ok: true, value: baseFiles[path] ?? null }),
    createBlob: async (_r: unknown, content: string) => { calls.push(`blob ${content.trim().split('\n').pop()}`); return { ok: true, value: { sha: `b${calls.length}` } }; },
    createTree: async () => { calls.push('tree'); return { ok: true, value: { sha: 'tree1' } }; },
    createCommit: async () => { calls.push('commit'); return { ok: true, value: { sha: 'c1' } }; },
    createRef: async (_r: unknown, branch: string) => { calls.push(`ref ${branch}`); return { ok: true, value: { ref: branch } }; },
    createPull: async (_r: unknown, p: { head: string; base: string; title: string }) => { calls.push(`pull ${p.head}->${p.base} ${p.title}`); return { ok: true, value: { url: 'https://github.com/acme/web/pull/7' } }; },
  } as unknown as GithubApi;
  return { api, calls };
}

describe('the setup pull request', () => {
  test('the .gitignore lines the setup commit added, onto the base branch\'s own .gitignore', () => {
    const { dir } = repo();
    expect(addedIgnoreLines(dir, '.gitignore')).toEqual(['# Capy', '!/keep.lock']);
    expect(ignoreForBase('dist\n', ['# Capy', '!/keep.lock'])).toBe('dist\n\n# Capy\n!/keep.lock\n');
    expect(ignoreForBase(null, ['# Capy', '!/keep.lock'])).toBe('# Capy\n!/keep.lock\n');
    expect(ignoreForBase('# Capy\n!/keep.lock\n', ['# Capy', '!/keep.lock'])).toBeUndefined();
  });

  test('on top of the default branch: the setup commit itself is pushed as the PR branch', async () => {
    const { dir, parent } = repo();
    const { api, calls } = fakeGithub(parent, {});
    const pushed: string[] = [];
    const pr = await openSetupPullRequest(dir, 'HEAD', { github: () => api, branchName: () => 'capy/setup-x', push: (_f, _r, b) => { pushed.push(b); return true; } });
    expect(pr).toEqual({ kind: 'opened', url: 'https://github.com/acme/web/pull/7', base: 'main', files: ['.gitignore', 'keep.lock'] });
    expect(pushed).toEqual(['capy/setup-x']);
    expect(calls).toEqual(['pull capy/setup-x->main Set up Capy for this project']);
  });

  test('the default branch moved on: the same files, through the API, on its own .gitignore', async () => {
    const { dir } = repo();
    const { api, calls } = fakeGithub('someone-elses-commit', { '.gitignore': 'node_modules\ndist\n' });
    const pushed: string[] = [];
    const pr = await openSetupPullRequest(dir, 'HEAD', { github: () => api, branchName: () => 'capy/setup-y', push: (_f, _r, b) => { pushed.push(b); return true; } });
    expect(pr.kind).toBe('opened');
    expect(pushed).toEqual([]);
    expect(calls).toContain('ref capy/setup-y');
    expect(calls).toContain('blob !/keep.lock');
    expect(calls.at(-1)).toBe('pull capy/setup-y->main Set up Capy for this project');
  });

  test('a failed push falls back to the API', async () => {
    const { dir, parent } = repo();
    const { api, calls } = fakeGithub(parent, {});
    const pr = await openSetupPullRequest(dir, 'HEAD', { github: () => api, branchName: () => 'capy/setup-z', push: () => false });
    expect(pr.kind).toBe('opened');
    expect(calls).toContain('ref capy/setup-z');
  });

  test('the base has both already: no pull request is needed', async () => {
    const { dir } = repo();
    const { api, calls } = fakeGithub('other', { 'keep.lock': '{"project_id":"p_1"}\n', '.gitignore': 'node_modules\n# Capy\n!/keep.lock\n' });
    expect(await openSetupPullRequest(dir, 'HEAD', { github: () => api, branchName: () => 'b' })).toEqual({ kind: 'already-on-base', base: 'main' });
    expect(calls).toEqual([]);
  });

  test('no gh, or an origin not on GitHub', async () => {
    const { dir } = repo();
    expect(await openSetupPullRequest(dir, 'HEAD', { github: () => undefined, branchName: () => 'b' })).toEqual({ kind: 'gh-missing' });
    git(dir, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/web.git');
    expect(await openSetupPullRequest(dir, 'HEAD', { github: () => undefined, branchName: () => 'b' })).toEqual({ kind: 'not-github' });
  });
});

describe('CAP-955: the setup pull request stacks on an open Capy pull request', () => {
  test('its files go through the API onto the open Capy branch, and the body says so', async () => {
    const { dir, parent } = repo();
    const { api, calls } = fakeGithub(parent, {});
    let body = '';
    const stacked = {
      ...api,
      getBranchHead: async (_r: unknown, b: string) => ({ ok: true as const, value: { commitSha: b === 'main' ? parent : 'capy-head', treeSha: 'tree0' } }),
      listOpenPulls: async () => ({ ok: true as const, value: [{ number: 3, head: 'capy/keep-lock-a', base: 'main', createdAt: '2026-11-29T00:00:00Z' }] }),
      createPull: async (r: unknown, p: { head: string; base: string; title: string; body: string }) => { body = p.body; return api.createPull(r as never, p); },
    } as GithubApi;
    const pushed: string[] = [];
    const pr = await openSetupPullRequest(dir, 'HEAD', { github: () => stacked, branchName: () => 'capy/setup-s', push: (_f, _r, b) => { pushed.push(b); return true; } });
    expect(pr).toMatchObject({ kind: 'opened', base: 'capy/keep-lock-a' });
    expect(pushed).toEqual([]);
    expect(calls.at(-1)).toBe('pull capy/setup-s->capy/keep-lock-a Set up Capy for this project');
    expect(body).toContain('Stacked on the Capy pull request from `capy/keep-lock-a`');
  });
});

describe('the setup commit, not whatever HEAD is later', () => {
  test('a commit made after setup is never pushed or read as the setup commit', async () => {
    const { dir, parent } = repo();
    const setupCommit = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'later.txt'), 'x\n');
    git(dir, 'add', 'later.txt');
    git(dir, 'commit', '-q', '-m', 'later work');
    const { api } = fakeGithub(parent, {});
    const pushed: string[] = [];
    const pr = await openSetupPullRequest(dir, setupCommit, { github: () => api, branchName: () => 'capy/setup-s', push: (_f, rev, b) => { pushed.push(`${rev} ${b}`); return true; } });
    expect(pushed).toEqual([`${setupCommit} capy/setup-s`]);
    expect(pr).toMatchObject({ kind: 'opened', files: ['.gitignore', 'keep.lock'] });
    expect(addedIgnoreLines(dir, '.gitignore', setupCommit)).toEqual(['# Capy', '!/keep.lock']);
  });
});

describe('agent mode: the git action the agent carries out itself', () => {
  test('files, message, branch, base and the pull request, with no git run beyond reading', () => {
    const { dir } = repo();
    const before = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/main', before);
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    expect(originDefaultBranch(dir)).toBe('main');
    const action = agentGitAction(dir, { files: ['keep.lock', '.gitignore'] }, { branchName: () => 'capy/setup-a' });
    expect(action).toMatchObject({ folder: dir, files: ['keep.lock', '.gitignore'], commit_message: 'Set up Capy for this project', branch: 'capy/setup-a', base: 'main' });
    expect(action.pull_request?.title).toBe('Set up Capy for this project');
    expect(action.commands).toEqual(['git add -- keep.lock .gitignore', 'git commit --only -m "Set up Capy for this project" -- keep.lock .gitignore']);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(before);
  });

  test('in a subfolder: files and commands stay folder-relative, the pull request body names repository paths', () => {
    const { dir } = repo();
    const sub = join(dir, 'app');
    mkdirSync(sub);
    const action = agentGitAction(sub, { files: ['keep.lock'] }, { branchName: () => 'b' });
    expect(action.files).toEqual(['keep.lock']);
    expect(action.commands[0]).toBe('git add -- keep.lock');
    expect(action.pull_request?.body).toContain('`app/keep.lock`');
    expect(action.base).toBeNull();
  });

  test('--pr no, or no origin: a commit only', () => {
    const { dir } = repo();
    expect(agentGitAction(dir, { files: ['keep.lock'], prAnswer: 'no' }, { branchName: () => 'b' }).pull_request).toBeNull();
    git(dir, 'remote', 'remove', 'origin');
    const action = agentGitAction(dir, { files: ['keep.lock'] }, { branchName: () => 'b' });
    expect(action.pull_request).toBeNull();
    expect(action.base).toBeNull();
  });
});
