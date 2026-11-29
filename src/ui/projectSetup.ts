import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import inquirer from 'inquirer';
import { isGitRepo } from '../deploy/git';
import { isInteractive } from './interactive';
import { folderTree, isListedFolderName, PACKAGE_MARKERS } from './folderTree';
import { SETUP_COPY } from '../core/setupCopy';
import { clearPullRequestPending, githubSignInState, markPullRequestPending, openSetupPullRequest, pullRequestLines, runTerminalSignIn, type GithubSignInState, type SetupPullRequest } from '../git/setupPullRequest';

/** The folder picker's question and first choice; the agent's form asks the same. */
export const FOLDER_QUESTION = SETUP_COPY.folder.question;
export const THIS_FOLDER_CHOICE = SETUP_COPY.folder.thisFolder;

/** The keepless-or-shared question and its two choices; the agent's form asks the same, word for word. */
export const SETUP_SHARING_QUESTION = SETUP_COPY.share.question;
export const SHARE_CHOICE = {
  /** The terminal pre-selects it; an agent's form has no default, so "(default)" is the terminal's alone. */
  folderOnly: { ...SETUP_COPY.share.folderOnly, terminalSuffix: ' (default)' },
  shared: SETUP_COPY.share.shared,
} as const;

/**
 * Bound only after the person confirms a folder. Browsing performs no writes.
 * A tree the person opens and closes (CAP-929): see `folderTree.ts` for the keys.
 */
export async function pickProjectFolder(folder: string): Promise<string> {
  return folderTree({ message: FOLDER_QUESTION, start: folder });
}

export async function chooseSetupSharing(folder: string, human: boolean): Promise<boolean> {
  if (!human || !isInteractive() || !isGitRepo(folder)) return false;
  const { share } = await inquirer.prompt<{ share: boolean }>([{
    type: 'list',
    name: 'share',
    message: SETUP_SHARING_QUESTION,
    default: false,
    choices: [
      {
        name: `${SHARE_CHOICE.folderOnly.label}${SHARE_CHOICE.folderOnly.terminalSuffix}\n    ${SHARE_CHOICE.folderOnly.description}`,
        short: SHARE_CHOICE.folderOnly.label,
        value: false,
      },
      {
        name: `${SHARE_CHOICE.shared.label}\n    ${SHARE_CHOICE.shared.description}`,
        short: SHARE_CHOICE.shared.label,
        value: true,
      },
    ],
  }]);
  return share;
}

/** Files that mark a folder as a project, besides a `.env`. */
const PROJECT_MARKERS: readonly string[] = ['.env', ...PACKAGE_MARKERS];

/** A subfolder that looks like a project, and the first marker file it holds (`.env` when it has one). */
export interface ProjectSubfolder {
  readonly name: string;
  readonly marker: string;
}

/**
 * Every subfolder of `folder` that looks like a project (it holds a `.env` or a package file), as the terminal lists
 * them, with no cap (Vincent, 2026-11-27: "Can you not cap?"): those
 * with a `.env` first, since that is what setup encrypts, then by name. Read-only; skips hidden and dependency
 * folders, as the terminal's picker does.
 */
export function projectSubfolders(folder: string): readonly ProjectSubfolder[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isListedFolderName(entry.name))
    .map(entry => entry.name)
    .filter(name => /^[A-Za-z0-9_@%+=:,.-]+$/.test(name))
    .flatMap(name => {
      // A subfolder that cannot be read is left out, rather than hiding every other one.
      const marker = PROJECT_MARKERS.find(m => {
        try {
          return statSync(join(folder, name, m), { throwIfNoEntry: false }) !== undefined;
        } catch {
          return false;
        }
      });
      return marker === undefined ? [] : [{ name, marker }];
    })
    .sort((a, b) => Number(b.marker === '.env') - Number(a.marker === '.env') || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * CAP-954, the terminal's last step of a shared setup, after keep.lock is committed: the pull request. Signed in, it
 * opens; signed out, the one question "Sign in to GitHub to open the pull request?" (gh's own browser sign-in, or
 * commit without a pull request); gh missing or an origin not on GitHub ask nothing. Returns the lines to print.
 */
export async function offerSetupPullRequest(folder: string, prAnswer: string | undefined, deps: TerminalPullRequestDeps = terminalDeps): Promise<readonly string[]> {
  // The marker stays until the step ends, so a sign-in left unfinished is picked up by `capy setup --pr yes`.
  deps.mark();
  const outcome = await terminalPullRequest(folder, prAnswer, deps);
  if (outcome.kind !== 'signed-out') deps.clear();
  return pullRequestLines(outcome);
}

/** What the terminal's pull request step needs; the real ones by default, stand-ins in tests. */
export interface TerminalPullRequestDeps {
  readonly state: () => GithubSignInState;
  readonly interactive: () => boolean;
  readonly ask: () => Promise<boolean>;
  readonly signIn: () => boolean;
  readonly open: () => Promise<SetupPullRequest>;
  readonly mark: () => void;
  readonly clear: () => void;
}

async function askSignIn(): Promise<boolean> {
  const copy = SETUP_COPY.github;
  const { signIn } = await inquirer.prompt<{ signIn: boolean }>([{
    type: 'list',
    name: 'signIn',
    message: copy.question,
    default: true,
    choices: [
      { name: `${copy.signIn.label}\n    ${copy.signIn.description}`, short: copy.signIn.label, value: true },
      { name: `${copy.noPr.label}\n    ${copy.noPr.description}`, short: copy.noPr.label, value: false },
    ],
  }]);
  return signIn;
}

const terminalDeps: TerminalPullRequestDeps = {
  state: () => githubSignInState(process.cwd()),
  interactive: () => isInteractive(),
  ask: askSignIn,
  signIn: runTerminalSignIn,
  open: () => openSetupPullRequest(process.cwd()),
  mark: () => markPullRequestPending(process.cwd(), {}),
  clear: () => clearPullRequestPending(process.cwd()),
};

async function terminalPullRequest(_folder: string, prAnswer: string | undefined, deps: TerminalPullRequestDeps): Promise<SetupPullRequest> {
  if (prAnswer === 'no') return { kind: 'declined' };
  const state = deps.state();
  if (state === 'not-github' || state === 'gh-missing') return { kind: state };
  if (state === 'signed-in') return deps.open();
  if (!deps.interactive()) return { kind: 'signed-out' };
  if (prAnswer !== 'yes' && !(await deps.ask())) return { kind: 'declined' };
  if (!deps.signIn()) return { kind: 'signed-out' };
  return deps.open();
}
