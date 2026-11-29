/**
 * CAP-954: the last step of a shared setup, after keep.lock is committed in the folder (progressive: nothing about it is
 * asked before it is needed). `capy setup` runs it on every pass while `.capy/pending-pr` says the pull request is
 * still to open:
 *
 * - `--no-pr` ("Commit without a pull request"): no pull request; the result says so.
 * - gh signed in: the pull request opens (the keep.lock pull request path, `openSetupPullRequest`).
 * - gh signed out: the terminal's question ("Sign in to GitHub" / "Commit without a pull request") as a form
 *   (GITHUB_SIGN_IN_REQUIRED). Its yes (`--pr yes`) starts gh's sign-in in the background and answers with a `link`
 *   (purpose `github`, GITHUB_SIGN_IN_WAITING) with the one-time code; its `answer.wait` is the same `capy setup --pr
 *   yes`, which waits for the sign-in and then opens the pull request.
 * - gh not installed, or an origin that is not on GitHub: nothing is asked; the result carries PULL_REQUEST_NOT_OPENED
 *   with the next step.
 */
import { SETUP_COPY } from '../core/setupCopy';
import { ERROR_CODES } from '../types/index';
import { EXIT_NEEDS_INPUT } from '../ui/interactive';
import type { ElicitationForm, ElicitationLink } from '../ui/elicitation';
import {
  clearPullRequestPending,
  githubSignInState,
  openSetupPullRequest,
  readPullRequestPending,
  pullRequestReport,
  runningSignIn,
  startBackgroundSignIn,
  waitForSignIn,
  type BackgroundSignIn,
  type GithubSignInState,
  type PendingPullRequest,
  type SetupPullRequest,
} from '../git/setupPullRequest';
import type { Refusal } from './refusal';

/** What the step adds to a finished setup, or the stop it makes. */
export type PullRequestStep =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'done';
      readonly fields: Readonly<Record<string, unknown>>;
      readonly warnings: readonly unknown[];
      /** The finished setup's own result, kept by the marker: a later run reports that setup, not "already set up". */
      readonly saved?: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: 'refusal'; readonly refusal: Refusal };

export interface PullRequestStepDeps {
  readonly pending: () => PendingPullRequest | undefined;
  readonly clear: () => void;
  readonly state: () => GithubSignInState;
  readonly running: () => BackgroundSignIn | undefined;
  readonly start: () => Promise<BackgroundSignIn | undefined>;
  readonly wait: () => Promise<'signed-in' | 'waiting' | 'stopped'>;
  readonly open: (commit: string) => Promise<SetupPullRequest>;
}

export function realPullRequestStepDeps(folder: string): PullRequestStepDeps {
  return {
    pending: () => readPullRequestPending(folder),
    clear: () => clearPullRequestPending(folder),
    state: () => githubSignInState(folder),
    running: () => runningSignIn(),
    start: () => startBackgroundSignIn(),
    wait: () => waitForSignIn(),
    open: (commit) => openSetupPullRequest(folder, commit),
  };
}

export interface PullRequestStepInput {
  /** `--pr` as typed: `no` is "Commit without a pull request". */
  readonly prAnswer?: string;
  readonly dryRun: boolean;
  /** `capy setup --pr <pr> --json`: the question's rerun, with the answer filled in. */
  readonly rerun: string;
  /** `capy setup --pr yes --json`: the sign-in's wait. */
  readonly again: string;
  /** `capy setup --pr no --json`: commit without a pull request. */
  readonly againWithoutPr: string;
}

function linkOf(signIn: BackgroundSignIn, input: PullRequestStepInput): ElicitationLink {
  return {
    kind: 'link',
    url: signIn.url,
    code: signIn.code,
    purpose: 'github',
    expires_at: signIn.expiresAt,
    instructions: SETUP_COPY.github.linkInstructions(input.againWithoutPr),
    answer: { wait: input.again },
  };
}

/** The terminal's question, word for word, with its two choices and their descriptions. */
export function signInForm(input: PullRequestStepInput): ElicitationForm {
  const copy = SETUP_COPY.github;
  return {
    kind: 'form',
    question: copy.question,
    details: {},
    display: copy.signInMessage,
    fields: [{
      name: 'pr',
      type: 'string',
      pattern: '^(yes|no)$',
      question: copy.question,
      description: copy.description,
      options: [
        { value: 'yes', label: copy.signIn.label, description: copy.signIn.description },
        { value: 'no', label: copy.noPr.label, description: copy.noPr.description },
      ],
    }],
    answer: { rerun: input.rerun },
  };
}

function ask(input: PullRequestStepInput): PullRequestStep {
  return {
    kind: 'refusal',
    refusal: { code: ERROR_CODES.GITHUB_SIGN_IN_REQUIRED, message: SETUP_COPY.github.signInMessage, exitCode: EXIT_NEEDS_INPUT, extra: { elicitation: signInForm(input) } },
  };
}

function stop(message: string, signIn: BackgroundSignIn, input: PullRequestStepInput): PullRequestStep {
  return {
    kind: 'refusal',
    refusal: { code: ERROR_CODES.GITHUB_SIGN_IN_WAITING, message, exitCode: EXIT_NEEDS_INPUT, extra: { elicitation: linkOf(signIn, input) } },
  };
}

function ended(deps: PullRequestStepDeps, pending: PendingPullRequest, pr: SetupPullRequest): PullRequestStep {
  deps.clear();
  const report = pullRequestReport(pr);
  return {
    kind: 'done',
    fields: report.pull_request === undefined ? { pull_request: null } : { pull_request: report.pull_request },
    warnings: report.warning === undefined ? [] : [report.warning],
    saved: pending.result,
  };
}

export async function pullRequestStep(input: PullRequestStepInput, deps: PullRequestStepDeps): Promise<PullRequestStep> {
  if (input.dryRun) return { kind: 'none' };
  const pending = deps.pending();
  if (pending === undefined) return { kind: 'none' };
  if (input.prAnswer !== undefined && input.prAnswer !== 'yes' && input.prAnswer !== 'no') {
    return { kind: 'refusal', refusal: { code: ERROR_CODES.SETUP_PR_INVALID, message: SETUP_COPY.github.prInvalid, exitCode: 1, extra: { options: ['yes', 'no'] } } };
  }
  if (input.prAnswer === 'no') return ended(deps, pending, { kind: 'declined' });
  const state = deps.state();
  if (state === 'not-github' || state === 'gh-missing') return ended(deps, pending, { kind: state });
  if (state === 'signed-in') return ended(deps, pending, await deps.open(pending.commit));
  // Signed out: the terminal's question first. Only its "Sign in to GitHub" starts a sign-in.
  if (input.prAnswer !== 'yes') return ask(input);
  const running = deps.running();
  if (running !== undefined) {
    const waited = await deps.wait();
    if (waited === 'signed-in') return ended(deps, pending, await deps.open(pending.commit));
    if (waited === 'waiting') return stop(SETUP_COPY.github.waitingMessage, running, input);
  }
  const started = await deps.start();
  if (started === undefined) return ended(deps, pending, { kind: 'failed', code: ERROR_CODES.GITHUB_SIGN_IN_REQUIRED, reason: SETUP_COPY.github.signInFailed });
  return stop(SETUP_COPY.github.signInStarted, started, input);
}
