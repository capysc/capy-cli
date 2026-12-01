import { expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realDeps, reportRepoLink, throttleKey } from '../../src/core/repoLinkReporter';
import type { ProjectRepoReport, ProjectRepoReportResponse } from '../../src/service/serviceClient';

test.each(['sha1', 'sha256'])('repo reports use only the committed project lock (%s)', async format => {
  const repo = mkdtempSync(join(tmpdir(), 'capy-commit-'));
  const folder = join(repo, 'nested');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const lock = (path: string, projectId: string) => writeFileSync(join(path, 'keep.lock'), JSON.stringify({ project_id: projectId }));
  const report = async (cwd: string, stamp?: string) => {
    const capture = mock(async (_org: string, _project: string, link: ProjectRepoReport) => ({
      ok: true, known_repos: [], link: { ...link, project_id: 'project1', github_repo_id: null, first_seen_at: '', last_seen_at: '' },
    } satisfies ProjectRepoReportResponse));
    const result = await reportRepoLink({
      cwd, projectId: 'project1', orgId: 'org1',
      client: { putProjectRepo: capture },
    }, { ...realDeps, disabled: () => false, readStamp: key => key === stamp ? Date.now() : undefined, writeStamp: () => undefined });
    return result.status === 'reported' ? capture.mock.calls[0]?.[2] : undefined;
  };
  try {
    git('init', '--object-format=' + format);
    git('config', 'user.email', 'test@example.org');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    mkdirSync(folder);
    lock(repo, 'project1');
    git('add', 'keep.lock');
    git('commit', '-qm', 'root lock');
    expect(await report(repo)).toBeUndefined();
    git('remote', 'add', 'origin', 'https://gitlab.com/example/repo.git');
    expect((await report(repo))?.keep_lock_commit).toBe(git('rev-parse', 'HEAD'));
    lock(folder, 'project1');
    const unverified = await report(folder);
    expect(unverified).toEqual({ path: 'nested', host: 'gitlab.com', owner: 'example', name: 'repo' });
    const unverifiedKey = throttleKey('project1', unverified!);
    git('add', 'nested/keep.lock');
    expect(await report(folder)).not.toHaveProperty('keep_lock_commit');
    lock(folder, 'other-project');
    git('add', 'nested/keep.lock');
    git('commit', '-qm', 'different project');
    lock(folder, 'project1');
    expect(await report(folder)).not.toHaveProperty('keep_lock_commit');
    git('add', 'nested/keep.lock');
    git('commit', '-qm', 'matching project');
    lock(folder, 'other-project');
    expect(await report(folder, unverifiedKey)).toMatchObject({ path: 'nested', keep_lock_commit: git('rev-parse', 'HEAD') });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}, 30000);
