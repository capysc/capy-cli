import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGitRepo, syncTrackedKeepFromWorkingCopy } from '../deploy/git';
import { CapyError, ERROR_CODES } from '../types';
import { tracksKeepLock } from './keepTracking';

/** Set policy before the first lockfile write, including in a folder that may become a Git repository later. */
export function configureSetupTracking(folder: string, share: boolean): void {
  const inGit = isGitRepo(folder);
  if (inGit && spawnSync('git', ['ls-files', '--error-unmatch', '--', 'keep.lock'], { cwd: folder, stdio: 'ignore' }).status === 0) {
    throw new CapyError('This folder already has a tracked keep.lock. Restore it before setting up the project.', ERROR_CODES.INVALID_FORMAT);
  }
  const file = join(folder, '.gitignore');
  const contents = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const rule = share ? '!/keep.lock' : '/keep.lock';
  const localRule = contents.split(/\r?\n/).includes(rule);
  if ((share && !tracksKeepLock(folder)) || (!share && (!localRule || tracksKeepLock(folder)))) {
    appendFileSync(file, `${contents && !contents.endsWith('\n') ? '\n' : ''}# Capy\n${rule}\n`, 'utf8');
  }
  if (share !== tracksKeepLock(folder)) {
    throw new CapyError('Git could not apply this tracking choice to keep.lock. Check the ignore rules for this folder.', ERROR_CODES.INVALID_FORMAT);
  }
}

/** The lines of a .gitignore that Capy writes: a "# Capy" heading and the entries under it, up to a blank line or comment. */
export function capyLines(contents: string): readonly boolean[] {
  let inBlock = false;
  return contents.split(/\r?\n/).map((line) => {
    if (line.trim() === '# Capy') { inBlock = true; return true; }
    if (line.trim() === '') { inBlock = false; return true; }
    if (line.startsWith('#')) { inBlock = false; return false; }
    return inBlock;
  });
}

function git(folder: string, args: readonly string[]): { readonly ok: boolean; readonly out: string } {
  const r = spawnSync('git', args, { cwd: folder, encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout ?? '' };
}

/**
 * CAP-948: whether this folder's .gitignore has uncommitted changes, and whether every one of them is a line Capy added
 * ("changed-by-capy"), so the shared setup can commit it with keep.lock without sweeping in the user's own edits.
 */
export function gitignoreChanges(folder: string): 'none' | 'changed-by-capy' | 'changed-by-others' {
  const file = join(folder, '.gitignore');
  if (!existsSync(file)) return 'none';
  const listed = git(folder, ['ls-files', '-v', '--', '.gitignore']).out;
  if (/^[Ss] /.test(listed)) return 'changed-by-others'; // skip-worktree (sparse checkout): leave it to the user
  const contents = readFileSync(file, 'utf8');
  const capy = capyLines(contents);
  const hasHead = git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
  const tracked = hasHead && git(folder, ['cat-file', '-e', 'HEAD:./.gitignore']).ok;
  let added: number[];
  if (!tracked) {
    added = capy.map((_, n) => n).filter((n) => !(n === capy.length - 1 && contents.endsWith('\n')));
  } else {
    const diff = git(folder, ['diff', '-U0', '--no-color', '--no-ext-diff', 'HEAD', '--', '.gitignore']);
    if (!diff.ok) return 'changed-by-others';
    added = [];
    for (const line of diff.out.split('\n')) {
      if (line.startsWith('-') && !line.startsWith('---')) return 'changed-by-others';
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk !== null) {
        const start = Number(hunk[1]); const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
        for (let k = 0; k < count; k += 1) added.push(start - 1 + k);
      }
    }
  }
  if (added.length === 0) return 'none';
  return added.every((n) => capy[n] === true) ? 'changed-by-capy' : 'changed-by-others';
}

/** CAP-948: the warning when the .gitignore holds changes that are not Capy's, so it was left out of the commit. */
export const GITIGNORE_NOT_COMMITTED = {
  code: 'GITIGNORE_NOT_COMMITTED',
  message: 'keep.lock is committed, but this folder\'s .gitignore was not: it has changes Capy did not make, and Capy never commits those. Until it is committed, teammates\' copies don\'t ignore Capy\'s files, such as the .env.pre-capy.old backup.', // COPY-FLAG
  next: 'Check the .gitignore in this folder, then commit it.', // COPY-FLAG
} as const;

export interface InitialKeepCommit {
  /** Whether the .gitignore went into the same commit, had nothing to commit, or was left out (see GITIGNORE_NOT_COMMITTED). */
  readonly gitignore: 'committed' | 'none' | 'left';
}

/**
 * Commit just this folder's marker, even when the user has staged unrelated files, and with it the ignore rules Capy added
 * to the folder's .gitignore when those are its only uncommitted changes (CAP-948).
 */
export function commitInitialKeep(folder: string): InitialKeepCommit {
  const changes = gitignoreChanges(folder);
  const paths = changes === 'changed-by-capy' ? ['keep.lock', '.gitignore'] : ['keep.lock'];
  try {
    syncTrackedKeepFromWorkingCopy(folder);
    execFileSync('git', ['add', '--', ...paths], { cwd: folder, stdio: 'pipe' });
    execFileSync('git', ['commit', '--only', '-m', 'Set up Capy for this project', '--', ...paths], { cwd: folder, stdio: 'pipe' });
  } catch (error) {
    throw new CapyError('The project is set up locally, but Git could not commit keep.lock. In the project folder, run git add -- keep.lock and git commit --only -m "Set up Capy" -- keep.lock.', ERROR_CODES.SERVICE_ERROR, { cause: error });
  }
  return { gitignore: changes === 'changed-by-capy' ? 'committed' : changes === 'none' ? 'none' : 'left' };
}

/** The terminal's line for a .gitignore left out of the setup commit, or nothing. */
export function initialKeepCommitLines(commit: InitialKeepCommit): readonly string[] {
  return commit.gitignore === 'left' ? [GITIGNORE_NOT_COMMITTED.message, GITIGNORE_NOT_COMMITTED.next] : [];
}
