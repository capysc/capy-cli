/** CAP-954: the terminal's pull request step after a shared setup's commit. */
import { describe, expect, test } from 'bun:test';
import { offerSetupPullRequest, type TerminalPullRequestDeps } from '../../src/ui/projectSetup';
import { SETUP_COPY } from '../../src/core/setupCopy';

function stand(over: Partial<TerminalPullRequestDeps> & { answer?: boolean; signedIn?: boolean }) {
  const calls: string[] = [];
  const deps: TerminalPullRequestDeps = {
    state: () => 'signed-out',
    interactive: () => true,
    ask: async () => { calls.push('ask'); return over.answer ?? true; },
    signIn: () => { calls.push('sign-in'); return over.signedIn ?? true; },
    open: async () => { calls.push('open'); return { kind: 'opened', url: 'https://github.com/acme/web/pull/7', base: 'main', files: ['keep.lock'] }; },
    mark: () => { calls.push('mark'); },
    clear: () => { calls.push('clear'); },
    ...over,
  };
  return { deps, calls };
}

describe('the terminal pull request step', () => {
  test('signed in: the pull request opens and its link is printed', async () => {
    const { deps, calls } = stand({ state: () => 'signed-in' });
    expect(await offerSetupPullRequest('.', undefined, deps)).toEqual([SETUP_COPY.github.opened('https://github.com/acme/web/pull/7')]);
    expect(calls).toEqual(['mark', 'open', 'clear']);
  });

  test('signed out: the question, then gh\'s sign-in, then the pull request', async () => {
    const { deps, calls } = stand({});
    await offerSetupPullRequest('.', undefined, deps);
    expect(calls).toEqual(['mark', 'ask', 'sign-in', 'open', 'clear']);
  });

  test('"Commit without a pull request": nothing is opened', async () => {
    const { deps, calls } = stand({ answer: false });
    expect(await offerSetupPullRequest('.', undefined, deps)).toEqual([SETUP_COPY.github.notOpened.declined, SETUP_COPY.github.notOpened.next]);
    expect(calls).toEqual(['mark', 'ask', 'clear']);
  });

  test('a sign-in that did not finish keeps the marker, and says how to finish', async () => {
    const { deps, calls } = stand({ signedIn: false });
    expect(await offerSetupPullRequest('.', undefined, deps)).toEqual([SETUP_COPY.github.signInNotFinished, SETUP_COPY.github.notOpened.nextSignIn]);
    expect(calls).toEqual(['mark', 'ask', 'sign-in']);
  });

  test('gh missing asks nothing', async () => {
    const { deps, calls } = stand({ state: () => 'gh-missing' });
    expect(await offerSetupPullRequest('.', undefined, deps)).toEqual([SETUP_COPY.github.notOpened.ghMissing, SETUP_COPY.github.notOpened.nextGhMissing]);
    expect(calls).toEqual(['mark', 'clear']);
  });
});
