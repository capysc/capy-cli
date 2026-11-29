/**
 * CAP-954: a shared setup's pull request is the step after the folder is set up and committed (progressive: nothing
 * about it is asked before). Signed out, the agent is asked the terminal's question; its yes starts the GitHub CLI's
 * sign-in and hands back a link; the same `capy setup --pr yes` waits for it and opens the pull request.
 */
import { describe, expect, test } from 'bun:test';
import { pullRequestStep, signInForm, type PullRequestStepDeps, type PullRequestStepInput } from '../../src/commands/setupPullRequestStep';
import { setupOutcome, type SetupCommandOptions, type SetupDeps } from '../../src/commands/setupCommand';
import { SETUP_COPY } from '../../src/core/setupCopy';
import type { GithubSignInState, SetupPullRequest } from '../../src/git/setupPullRequest';
import { ERROR_CODES } from '../../src/types/index';

const INPUT: PullRequestStepInput = {
  dryRun: false,
  rerun: 'capy setup --pr <pr> --json',
  again: 'capy setup --pr yes --json',
  againWithoutPr: 'capy setup --pr no --json',
};

const SAVED = { created: true, project: { id: 'p_1', name: 'web' }, warnings: [{ code: 'ENV_IN_GIT_HISTORY' }] };
const SIGN_IN = { code: 'ABCD-1234', url: 'https://github.com/login/device', expiresAt: '2026-11-29T23:30:00.000Z' };
const OPENED: SetupPullRequest = { kind: 'opened', url: 'https://github.com/acme/web/pull/7', base: 'main', files: ['keep.lock', '.gitignore'] };

interface Stand {
  readonly pending?: boolean;
  readonly state?: GithubSignInState;
  readonly running?: boolean;
  readonly wait?: 'signed-in' | 'waiting' | 'stopped';
  readonly start?: boolean;
  readonly open?: SetupPullRequest;
}

function stand(over: Stand) {
  const calls: string[] = [];
  const deps: PullRequestStepDeps = {
    pending: () => (over.pending === false ? undefined : { commit: 'abc1234', result: SAVED }),
    clear: () => { calls.push('clear'); },
    state: () => over.state ?? 'signed-out',
    running: () => (over.running === true ? SIGN_IN : undefined),
    start: async () => { calls.push('start'); return over.start === false ? undefined : SIGN_IN; },
    wait: async () => { calls.push('wait'); return over.wait ?? 'signed-in'; },
    open: async (commit) => { calls.push(`open ${commit}`); return over.open ?? OPENED; },
  };
  return { deps, calls };
}

describe('the pull request step', () => {
  test('nothing to do without the marker, or in a dry run', async () => {
    expect((await pullRequestStep(INPUT, stand({ pending: false }).deps)).kind).toBe('none');
    expect((await pullRequestStep({ ...INPUT, dryRun: true }, stand({}).deps)).kind).toBe('none');
  });

  test('signed in: the pull request opens and the marker goes', async () => {
    const { deps, calls } = stand({ state: 'signed-in' });
    const step = await pullRequestStep(INPUT, deps);
    expect(step).toEqual({ kind: 'done', fields: { pull_request: { url: OPENED.kind === 'opened' ? OPENED.url : '', base: 'main', files: ['keep.lock', '.gitignore'] } }, warnings: [], saved: SAVED });
    expect(calls).toEqual(['open abc1234', 'clear']);
  });

  test('signed out, no answer yet: the terminal\'s question, word for word, and nothing started', async () => {
    const { deps, calls } = stand({});
    const step = await pullRequestStep(INPUT, deps);
    expect(step.kind).toBe('refusal');
    if (step.kind !== 'refusal') return;
    expect(step.refusal.code).toBe(ERROR_CODES.GITHUB_SIGN_IN_REQUIRED);
    expect(step.refusal.exitCode).toBe(3);
    const form = step.refusal.extra?.elicitation as ReturnType<typeof signInForm>;
    expect(form.kind).toBe('form');
    expect(form.question).toBe(SETUP_COPY.github.question);
    expect(form.fields.map((f) => f.name)).toEqual(['pr']);
    expect(form.fields[0].options).toEqual([
      { value: 'yes', label: SETUP_COPY.github.signIn.label, description: SETUP_COPY.github.signIn.description },
      { value: 'no', label: SETUP_COPY.github.noPr.label, description: SETUP_COPY.github.noPr.description },
    ]);
    expect(form.answer.rerun).toBe('capy setup --pr <pr> --json');
    expect(calls).toEqual([]);
  });

  test('"Commit without a pull request": done, with the warning and its next step', async () => {
    const { deps, calls } = stand({});
    const step = await pullRequestStep({ ...INPUT, prAnswer: 'no' }, deps);
    expect(step).toEqual({
      kind: 'done',
      fields: { pull_request: null },
      warnings: [{ code: 'PULL_REQUEST_NOT_OPENED', message: SETUP_COPY.github.notOpened.declined, next: SETUP_COPY.github.notOpened.next }],
      saved: SAVED,
    });
    expect(calls).toEqual(['clear']);
  });

  test('"Sign in to GitHub": a link with gh\'s code, whose wait is the same setup', async () => {
    const { deps, calls } = stand({});
    const step = await pullRequestStep({ ...INPUT, prAnswer: 'yes' }, deps);
    expect(step.kind).toBe('refusal');
    if (step.kind !== 'refusal') return;
    expect(step.refusal.code).toBe(ERROR_CODES.GITHUB_SIGN_IN_WAITING);
    expect(step.refusal.extra?.elicitation).toMatchObject({ kind: 'link', purpose: 'github', url: SIGN_IN.url, code: SIGN_IN.code, answer: { wait: 'capy setup --pr yes --json' } });
    expect(calls).toEqual(['start']);
  });

  test('the wait: signed in opens the pull request; still waiting hands back the same code', async () => {
    const done = stand({ running: true, wait: 'signed-in' });
    expect((await pullRequestStep({ ...INPUT, prAnswer: 'yes' }, done.deps)).kind).toBe('done');
    expect(done.calls).toEqual(['wait', 'open abc1234', 'clear']);

    const waiting = stand({ running: true, wait: 'waiting' });
    const step = await pullRequestStep({ ...INPUT, prAnswer: 'yes' }, waiting.deps);
    expect(step.kind === 'refusal' && step.refusal.code).toBe(ERROR_CODES.GITHUB_SIGN_IN_WAITING);
    expect(waiting.calls).toEqual(['wait']);
  });

  test('a sign-in that stopped is started again', async () => {
    const { deps, calls } = stand({ running: true, wait: 'stopped' });
    await pullRequestStep({ ...INPUT, prAnswer: 'yes' }, deps);
    expect(calls).toEqual(['wait', 'start']);
  });

  test('gh missing or an origin not on GitHub asks nothing: a warning with the next step', async () => {
    const missing = await pullRequestStep(INPUT, stand({ state: 'gh-missing' }).deps);
    expect(missing).toMatchObject({ kind: 'done', warnings: [{ code: 'PULL_REQUEST_NOT_OPENED', message: SETUP_COPY.github.notOpened.ghMissing, next: SETUP_COPY.github.notOpened.nextGhMissing }] });
    const elsewhere = await pullRequestStep(INPUT, stand({ state: 'not-github' }).deps);
    expect(elsewhere).toMatchObject({ kind: 'done', warnings: [{ message: SETUP_COPY.github.notOpened.notGithub }] });
  });

  test('an answer other than yes or no is refused, and the marker stays', async () => {
    const { deps, calls } = stand({});
    const step = await pullRequestStep({ ...INPUT, prAnswer: 'maybe' }, deps);
    expect(step.kind === 'refusal' && step.refusal.code).toBe(ERROR_CODES.SETUP_PR_INVALID);
    expect(calls).toEqual([]);
  });

  test('a pull request that fails never fails the setup', async () => {
    const step = await pullRequestStep(INPUT, stand({ state: 'signed-in', open: { kind: 'failed', code: 'KEEP_PR_CREATE_FAILED', reason: 'GitHub said no.' } }).deps);
    expect(step).toMatchObject({ kind: 'done', fields: { pull_request: null }, warnings: [{ message: SETUP_COPY.github.notOpened.failed('GitHub said no.') }] });
  });
});

describe('capy setup runs the step after the folder, before the agent instructions', () => {
  const CREATED = { ok: true, created: true, org: { id: 'org_1', name: 'Acme' }, project: { id: 'p_1', name: 'web' }, branch: { name: 'development', protected: false }, shared_through_git: true };

  function setupDeps(step: Awaited<ReturnType<NonNullable<SetupDeps['pullRequest']>>>) {
    const calls: string[] = [];
    const deps: SetupDeps = {
      localOnly: () => false,
      pendingPair: () => 'none',
      pair: async () => ({ kind: 'done', body: {} }),
      folder: async () => ({ kind: 'done', result: CREATED }),
      linked: async () => ({ activeBranch: 'development' }),
      session: async () => undefined,
      agentsFiles: () => { calls.push('agents'); return []; },
      discovery: () => ({ catalog_version: 1, services: [], unmapped: [], infrastructure: [], scanned: { files: 0, truncated: false, names_capped: false } }),
      pullRequest: async (input) => { calls.push(`pr ${input.prAnswer ?? '-'} ${input.rerun}`); return step; },
    };
    return { deps, calls };
  }
  const options: SetupCommandOptions = { answers: { folder: 'web' } };

  test('a stop of the step is the stop of setup, and its rerun keeps the folder', async () => {
    const { deps, calls } = setupDeps({ kind: 'refusal', refusal: { code: ERROR_CODES.GITHUB_SIGN_IN_REQUIRED, message: 'm', exitCode: 3 } });
    const outcome = await setupOutcome(options, deps);
    expect(outcome.kind === 'refusal' && outcome.refusal.code).toBe(ERROR_CODES.GITHUB_SIGN_IN_REQUIRED);
    expect(calls).toEqual(['pr - capy setup --folder web --pr <pr> --json']);
  });

  test('a rerun of an already set up folder reports the setup the marker kept, with its warnings', async () => {
    const pr = { url: 'https://github.com/acme/web/pull/7', base: 'main', files: ['keep.lock'] };
    const saved = { ...CREATED, warnings: [{ code: 'ENV_IN_GIT_HISTORY' }], pull_request_pending: true };
    const { deps } = setupDeps({ kind: 'done', fields: { pull_request: pr }, warnings: [], saved });
    const outcome = await setupOutcome({ answers: { prAnswer: 'yes' } }, { ...deps, folder: async () => ({ kind: 'sync' }) });
    expect(outcome.kind).toBe('done');
    if (outcome.kind !== 'done') return;
    expect(outcome.result).toMatchObject({ created: true, project: { id: 'p_1' }, pull_request: pr, warnings: [{ code: 'ENV_IN_GIT_HISTORY' }] });
    expect(outcome.result.already_set_up).toBeUndefined();
    expect(outcome.result.pull_request_pending).toBeUndefined();
  });

  test('once the hand-made commit is found, the refused commit\'s warning and committed: false are gone', async () => {
    const pr = { url: 'https://github.com/acme/web/pull/8', base: 'main', files: ['keep.lock'] };
    const saved = { ...CREATED, committed: false, pull_request_pending: true, warnings: [{ code: 'SETUP_COMMIT_FAILED' }, { code: 'ENV_IN_GIT_HISTORY' }] };
    const { deps } = setupDeps({ kind: 'done', fields: { pull_request: pr }, warnings: [], saved });
    const outcome = await setupOutcome({ answers: {} }, { ...deps, folder: async () => ({ kind: 'sync' }) });
    expect(outcome.kind === 'done' && outcome.result.warnings).toEqual([{ code: 'ENV_IN_GIT_HISTORY' }]);
    expect(outcome.kind === 'done' && outcome.result.committed).toBeUndefined();
  });

  test('the finished setup carries pull_request, and the agent instructions follow', async () => {
    const pr = { url: 'https://github.com/acme/web/pull/7', base: 'main', files: ['keep.lock'] };
    const { deps, calls } = setupDeps({ kind: 'done', fields: { pull_request: pr }, warnings: [] });
    const outcome = await setupOutcome({ answers: { ...options.answers, prAnswer: 'yes' } }, deps);
    expect(outcome.kind === 'done' && outcome.result.pull_request).toEqual(pr);
    expect(calls).toEqual(['pr yes capy setup --folder web --pr <pr> --json', 'agents']);
  });
});
