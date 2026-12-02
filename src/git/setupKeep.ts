import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGitRepo, syncTrackedKeepFromWorkingCopy } from '../deploy/git';
import { CapyError, ERROR_CODES } from '../types';
import { tracksKeepLock } from './keepTracking';
import { CAPY_GITIGNORE_ENTRIES } from '../files/fileManager';
import { SETUP_COPY } from '../core/setupCopy';
import { onlyCapyWrapped } from '../core/runScripts';

/** Set policy before the first lockfile write, including in a folder that may become a Git repository later. */
export function configureSetupTracking(folder: string, share: boolean): void {
  const inGit = isGitRepo(folder);
  if (inGit && spawnSync('git', ['ls-files', '--error-unmatch', '--', 'keep.lock'], { cwd: folder, stdio: 'ignore' }).status === 0) {
    throw new CapyError('This folder already has Capy\'s project file tracked in Git, and it is missing from disk. Restore it with Git before setting up the project.', ERROR_CODES.INVALID_FORMAT);
  }
  const file = join(folder, '.gitignore');
  const contents = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const rule = share ? '!/keep.lock' : '/keep.lock';
  const localRule = contents.split(/\r?\n/).includes(rule);
  if ((share && !tracksKeepLock(folder)) || (!share && (!localRule || tracksKeepLock(folder)))) {
    appendFileSync(file, `${contents && !contents.endsWith('\n') ? '\n' : ''}# Capy\n${rule}\n`, 'utf8');
  }
  if (share !== tracksKeepLock(folder)) {
    throw new CapyError('Git could not apply this tracking choice to Capy\'s project file. Check the ignore rules for this folder.', ERROR_CODES.INVALID_FORMAT);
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
  message: 'This folder\'s .gitignore stays out of the setup commit: it has changes Capy did not make, and Capy never commits those. Until it is committed, teammates\' copies don\'t ignore Capy\'s files, such as the .env.pre-capy.old backup.', // COPY-FLAG
  next: 'Check the .gitignore in this folder, then commit it.', // COPY-FLAG
} as const;

/** A shared setup whose commit Git refused: its code (the copy is SETUP_COPY.commitFailed). */
export const SETUP_COMMIT_FAILED = { code: SETUP_COPY.commitFailed.code } as const;

/** Git's own reason, from the failed command's stderr: its first `fatal:` or `error:` line, else its first line. */
export function gitReasonOf(error: unknown): string {
  const stderr = (error as { stderr?: Buffer | string } | undefined)?.stderr;
  const text = (Buffer.isBuffer(stderr) ? stderr.toString('utf8') : typeof stderr === 'string' ? stderr : '').trim();
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const line = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? '';
  return line.replace(/^(fatal|error):\s*/, '').slice(0, 200);
}

/** Git's reason says it has no identity to commit with (name or email). */
export function isIdentityProblem(reason: string): boolean {
  return /auto-detect email|tell me who you are|user\.email|user\.name|empty ident/i.test(reason);
}

/** The commands that make the setup commit by hand, exactly as Capy runs them. */
export function setupCommitCommands(paths: readonly string[]): readonly string[] {
  return [`git add -- ${paths.join(' ')}`, `git commit --only -m "${SETUP_COPY.commitFailed.commitMessage}" -- ${paths.join(' ')}`];
}

export interface SetupCommitWarning {
  readonly code: string;
  readonly message: string;
  readonly next: string;
  /** Run in `folder`, in order, by whoever drives setup (the agent, or the human at a terminal). */
  readonly commands: readonly string[];
  readonly folder: string;
  /** Git has no identity: the human sets it first. Nobody else changes Git settings. */
  readonly identity: boolean;
}

/** The setup commit failed: the warning with Git's reason and the commands to make the commit by hand. */
export function setupCommitWarning(error: unknown, folder: string = process.cwd()): SetupCommitWarning {
  const details = error instanceof CapyError ? (error.details as { paths?: readonly string[]; reason?: string } | undefined) : undefined;
  const paths = details?.paths ?? ['keep.lock'];
  const reason = details?.reason ?? '';
  const identity = isIdentityProblem(reason);
  const copy = SETUP_COPY.commitFailed;
  return { code: copy.code, message: copy.message(reason), next: identity ? copy.nextIdentity : copy.next, commands: setupCommitCommands(paths), folder, identity };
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
  const paths = setupPaths(changes, folder);
  try {
    syncTrackedKeepFromWorkingCopy(folder);
    execFileSync('git', ['add', '--', ...paths], { cwd: folder, stdio: 'pipe' });
    execFileSync('git', ['commit', '--only', '-m', SETUP_COPY.commitFailed.commitMessage, '--', ...paths], { cwd: folder, stdio: 'pipe' });
  } catch (error) {
    const reason = gitReasonOf(error);
    throw new CapyError(SETUP_COPY.commitFailed.message(reason), SETUP_COMMIT_FAILED.code, { cause: error, paths, reason });
  }
  return { gitignore: changes === 'changed-by-capy' ? 'committed' : changes === 'none' ? 'none' : 'left' };
}

function setupPaths(changes: ReturnType<typeof gitignoreChanges>, folder: string): readonly string[] {
  return [...(changes === 'changed-by-capy' ? ['keep.lock', '.gitignore'] : ['keep.lock']), ...(scriptsWrappedByCapy(folder) ? ['package.json'] : [])];
}

/**
 * CAP-960: package.json goes into the setup commit when its only uncommitted change is Capy's `capy run` wrapping, and
 * nothing of it is staged. Any edit of the user's own keeps it out, so Capy never commits work that is not its own.
 */
export function scriptsWrappedByCapy(folder: string): boolean {
  const file = join(folder, 'package.json');
  if (!existsSync(file)) return false;
  if (!git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok) return false;
  if (git(folder, ['diff', '--cached', '--name-only', 'HEAD', '--', 'package.json']).out.trim() !== '') return false;
  const head = spawnSync('git', ['show', 'HEAD:./package.json'], { cwd: folder, encoding: 'utf8' });
  return onlyCapyWrapped(head.status === 0 ? head.stdout : undefined, readFileSync(file, 'utf8'));
}

/** What the setup commit holds, for whoever makes it: in agent mode the agent does (CAP-954), so Capy commits nothing. */
export interface SharedSetupFiles extends InitialKeepCommit {
  readonly files: readonly string[];
}

/** The setup commit's files, ready to commit (keep.lock brought up to date), without committing anything. */
export function sharedSetupFiles(folder: string): SharedSetupFiles {
  const changes = gitignoreChanges(folder);
  syncTrackedKeepFromWorkingCopy(folder);
  return { files: setupPaths(changes, folder), gitignore: changes === 'changed-by-capy' ? 'committed' : changes === 'none' ? 'none' : 'left' };
}

/** The terminal's line for a .gitignore left out of the setup commit, or nothing. */
export function initialKeepCommitLines(commit: InitialKeepCommit): readonly string[] {
  return commit.gitignore === 'left' ? [GITIGNORE_NOT_COMMITTED.message, GITIGNORE_NOT_COMMITTED.next] : [];
}
