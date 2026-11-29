import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGitRepo, syncTrackedKeepFromWorkingCopy } from '../deploy/git';
import { CapyError, ERROR_CODES } from '../types';
import { tracksKeepLock } from './keepTracking';
import { CAPY_GITIGNORE_ENTRIES } from '../files/fileManager';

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

/** Exactly the lines Capy writes to a .gitignore: its heading, its keep.lock rules and its own entries (CAP-948). */
export const CAPY_GITIGNORE_LINES: ReadonlySet<string> = new Set(['# Capy', '/keep.lock', '!/keep.lock', ...CAPY_GITIGNORE_ENTRIES]);

/** Whether a .gitignore line is one Capy writes, or blank. Anything else is the user's. */
export function isCapyLine(line: string): boolean {
  const trimmed = line.replace(/\r$/, '');
  return trimmed.trim() === '' || CAPY_GITIGNORE_LINES.has(trimmed);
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
  // An ignored .gitignore can't be added, and a teammate's clone wouldn't get it anyway.
  if (git(folder, ['check-ignore', '-q', '--no-index', '--', '.gitignore']).ok) return 'changed-by-others';
  const contents = readFileSync(file, 'utf8');
  const hasHead = git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
  const tracked = hasHead && git(folder, ['cat-file', '-e', 'HEAD:./.gitignore']).ok;
  // A staged edit of the user's own would be overwritten by the add: leave the file alone.
  const staged = git(folder, ['diff', '--cached', '--name-only', ...(hasHead ? ['HEAD'] : []), '--', '.gitignore']).out.trim();
  if (staged !== '') return 'changed-by-others';
  let added: string[];
  if (!tracked) {
    added = contents.split('\n');
    if (contents.endsWith('\n')) added.pop();
  } else {
    const diff = git(folder, ['diff', '-U0', '--no-color', '--no-ext-diff', 'HEAD', '--', '.gitignore']);
    if (!diff.ok) return 'changed-by-others';
    added = [];
    let inHunks = false;
    for (const line of diff.out.split('\n')) {
      if (line.startsWith('@@')) { inHunks = true; continue; }
      if (!inHunks || line === '' || line.startsWith('\\')) continue; // the file header, or "\ No newline at end of file"
      if (line.startsWith('-')) return 'changed-by-others';
      if (line.startsWith('+')) added.push(line.slice(1));
    }
  }
  if (added.length === 0) return 'none';
  return added.every(isCapyLine) ? 'changed-by-capy' : 'changed-by-others';
}

/** CAP-948: the warning when the .gitignore holds changes that are not Capy's, so it was left out of the commit. */
export const GITIGNORE_NOT_COMMITTED = {
  code: 'GITIGNORE_NOT_COMMITTED',
  message: 'keep.lock is committed, but this folder\'s .gitignore was not: it has changes Capy did not make, and Capy never commits those. Until it is committed, teammates\' copies don\'t ignore Capy\'s files, such as the .env.pre-capy.old backup.', // COPY-FLAG
  next: 'Check the .gitignore in this folder, then commit it.', // COPY-FLAG
} as const;

/**
 * A shared setup whose commit Git refused (no identity, a hook, a lock): the project is set up, so setup finishes with
 * this warning and the exact commands, and opens no pull request (benchmark run 2, 2026-11-29).
 */
export const SETUP_COMMIT_FAILED = {
  code: 'SETUP_COMMIT_FAILED',
  message: (reason: string): string => `The project is set up, but Git could not commit keep.lock${reason === '' ? '' : ` (${reason})`}, so no pull request was opened.`, // COPY-FLAG
  next: (paths: readonly string[]): string => `In the project folder, run git add -- ${paths.join(' ')} and git commit --only -m "Set up Capy for this project" -- ${paths.join(' ')}, then push the commit and open a pull request so teammates get keep.lock.`, // COPY-FLAG
} as const;

/** Git's own reason, from the failed command's stderr: its first `fatal:` or `error:` line, else its first line. */
export function gitReasonOf(error: unknown): string {
  const stderr = (error as { stderr?: Buffer | string } | undefined)?.stderr;
  const text = (Buffer.isBuffer(stderr) ? stderr.toString('utf8') : typeof stderr === 'string' ? stderr : '').trim();
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const line = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? '';
  return line.replace(/^(fatal|error):\s*/, '').slice(0, 200);
}

/** The setup commit failed: the warning (code, message, next), with the paths Capy tried to commit. */
export function setupCommitWarning(error: unknown): { readonly code: string; readonly message: string; readonly next: string } {
  const details = error instanceof CapyError ? (error.details as { paths?: readonly string[]; reason?: string } | undefined) : undefined;
  const paths = details?.paths ?? ['keep.lock'];
  return { code: SETUP_COMMIT_FAILED.code, message: SETUP_COMMIT_FAILED.message(details?.reason ?? ''), next: SETUP_COMMIT_FAILED.next(paths) };
}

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
    const reason = gitReasonOf(error);
    throw new CapyError(SETUP_COMMIT_FAILED.message(reason), SETUP_COMMIT_FAILED.code, { cause: error, paths, reason });
  }
  return { gitignore: changes === 'changed-by-capy' ? 'committed' : changes === 'none' ? 'none' : 'left' };
}

/** The terminal's line for a .gitignore left out of the setup commit, or nothing. */
export function initialKeepCommitLines(commit: InitialKeepCommit): readonly string[] {
  return commit.gitignore === 'left' ? [GITIGNORE_NOT_COMMITTED.message, GITIGNORE_NOT_COMMITTED.next] : [];
}
