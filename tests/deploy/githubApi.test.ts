/**
 * The `gh api` wrapper behind the keep.lock PR step. A fake runner stands in
 * for `gh`: no process is spawned and nothing reaches the network.
 */
import { describe, test, expect, mock } from 'bun:test';
import {
  commitMessageParts,
  createGhApi,
  isValidBranchName,
  parseGithubRemote,
  type GhRunResult,
  type GhRunner,
} from '../../src/deploy/githubApi';

const REPO = { owner: 'acme', name: 'app' };

interface Call {
  readonly args: readonly string[];
  readonly stdin?: string;
}

/** A runner that answers from `reply`; the mock library records every call. */
function recordingRunner(reply: (args: readonly string[]) => GhRunResult): { run: GhRunner; calls: () => Call[] } {
  const run = mock((args: readonly string[], _stdin?: string) => reply(args));
  return {
    run,
    calls: () => run.mock.calls.map(([args, stdin]): Call => ({ args, stdin })),
  };
}

const http = (status: number, body: unknown, exit = status >= 400 ? 1 : 0): GhRunResult => ({
  spawned: true,
  status: exit,
  stdout: `HTTP/2.0 ${status} X\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`,
});

describe('parseGithubRemote', () => {
  const expected = { owner: 'acme', name: 'app' };

  test.each([
    'git@github.com:acme/app.git',
    'git@github.com:acme/app',
    'https://github.com/acme/app.git',
    'https://github.com/acme/app',
    'https://github.com/acme/app/',
    'ssh://git@github.com/acme/app.git',
    'ssh://git@github.com:22/acme/app',
    'git://github.com/acme/app.git',
    'https://x-access-token:ghp_secret@github.com/acme/app.git',
    'https://user@GitHub.com/acme/app',
  ])('%s -> acme/app', (url) => {
    expect(parseGithubRemote(url)).toEqual(expected);
  });

  test.each([
    'git@gitlab.com:acme/app.git',
    'https://github.example.com/acme/app',
    'https://github.com.evil.test/acme/app',
    'https://github.com/acme',
    'https://github.com/acme/app/extra',
    '/tmp/origin.git',
    'file:///tmp/origin.git',
    '',
    'not a url',
  ])('%s is not a github.com repository', (url) => {
    expect(parseGithubRemote(url)).toBeNull();
  });

  test('userinfo never appears in the result', () => {
    const parsed = parseGithubRemote('https://x-access-token:ghp_secret@github.com/acme/app.git');
    expect(JSON.stringify(parsed)).not.toContain('ghp_secret');
  });
});

describe('isValidBranchName (git ref rules)', () => {
  test.each(['main', 'dev', 'release/1.2', 'capy/keep-lock-20260101-120000-ab12', 'feat/x_y'])('%s is valid', (n) => {
    expect(isValidBranchName(n)).toBe(true);
  });
  test.each(['', '-x', '/x', 'x/', 'a..b', 'a b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{b', '@', 'x.', 'a//b', '.hidden', 'x/.y', 'x.lock', 'a/x.lock'])(
    '%j is invalid',
    (n) => {
      expect(isValidBranchName(n)).toBe(false);
    },
  );
});

describe('createGhApi', () => {
  test('every call is an argv array to `gh api` on github.com and bodies go on stdin, never in argv', async () => {
    const { run, calls } = recordingRunner(() => http(200, { data: { createCommitOnBranch: { commit: { oid: 'c1' } } } }));
    const api = createGhApi(run);
    await api.createCommitOnBranch(REPO, { branch: 'capy/x', expectedHead: 'h', message: 'm', files: [{ path: 'keep.lock', content: 'SECRET-LOOKING-CONTENT' }] });
    const [call] = calls();
    expect(call.args.slice(0, 3)).toEqual(['api', '--hostname', 'github.com']);
    expect(call.args).toContain('--input');
    expect(call.args.join(' ')).not.toContain('SECRET-LOOKING-CONTENT');
    expect(call.args.join(' ')).not.toContain(Buffer.from('SECRET-LOOKING-CONTENT').toString('base64'));
    expect(call.stdin ?? '').toContain(Buffer.from('SECRET-LOOKING-CONTENT').toString('base64'));
    expect(call.args[call.args.length - 1]).toBe('graphql');
  });

  test('getRepo reads default_branch', async () => {
    const { run } = recordingRunner(() => http(200, { default_branch: 'develop' }));
    expect(await createGhApi(run).getRepo(REPO)).toEqual({ ok: true, value: { defaultBranch: 'develop' } });
  });

  test('a response without default_branch is a failed request, not an empty branch', async () => {
    const { run } = recordingRunner(() => http(200, {}));
    expect(await createGhApi(run).getRepo(REPO)).toEqual({ ok: false, kind: 'REQUEST_FAILED' });
  });

  test('listBranches: one name per line, --paginate, decided by exit status only', async () => {
    const { run, calls } = recordingRunner(() => ({ spawned: true, status: 0, stdout: 'main\ndev\n\nfeat/x\n' }));
    const result = await createGhApi(run).listBranches(REPO);
    expect(result).toEqual({ ok: true, value: ['main', 'dev', 'feat/x'] });
    expect(calls()[0].args).toContain('--paginate');
  });

  test('listBranches: non-zero exit is REQUEST_FAILED; exit 4 is GH_UNAVAILABLE', async () => {
    const failed = createGhApi(() => ({ spawned: true, status: 1, stdout: 'main' }));
    expect(await failed.listBranches(REPO)).toEqual({ ok: false, kind: 'REQUEST_FAILED' });
    const auth = createGhApi(() => ({ spawned: true, status: 4, stdout: '' }));
    expect(await auth.listBranches(REPO)).toEqual({ ok: false, kind: 'GH_UNAVAILABLE' });
  });

  test('gh that cannot be started, or exits 4 (auth required), is GH_UNAVAILABLE', async () => {
    const missing = createGhApi(() => ({ spawned: false, status: null, stdout: '' }));
    expect(await missing.getRepo(REPO)).toEqual({ ok: false, kind: 'GH_UNAVAILABLE' });
    const auth = createGhApi(() => ({ spawned: true, status: 4, stdout: '' }));
    expect(await auth.getRepo(REPO)).toEqual({ ok: false, kind: 'GH_UNAVAILABLE' });
  });

  test('HTTP statuses decide: 401 -> GH_UNAVAILABLE, 404 -> NOT_FOUND, 422/500 -> REQUEST_FAILED with the status', async () => {
    expect(await createGhApi(() => http(401, {})).getRepo(REPO)).toEqual({ ok: false, kind: 'GH_UNAVAILABLE', status: 401 });
    expect(await createGhApi(() => http(404, {})).getRepo(REPO)).toEqual({ ok: false, kind: 'NOT_FOUND', status: 404 });
    expect(await createGhApi(() => http(422, {})).createRef(REPO, 'b', 'sha')).toEqual({ ok: false, kind: 'REQUEST_FAILED', status: 422 });
    expect(await createGhApi(() => http(500, {})).getRepo(REPO)).toEqual({ ok: false, kind: 'REQUEST_FAILED', status: 500 });
  });

  test('the wording of an error body is never consulted', async () => {
    const reworded = createGhApi(() => http(404, { message: 'Branch not found' }));
    const other = createGhApi(() => http(404, { message: 'zzz' }));
    expect(await reworded.getRepo(REPO)).toEqual(await other.getRepo(REPO));
  });

  test('getBranchHead: ref lookup then commit lookup; the branch is URL-encoded per segment', async () => {
    const { run, calls } = recordingRunner((args) => {
      const endpoint = args[args.length - 1];
      return endpoint.includes('/git/ref/heads/')
        ? http(200, { object: { sha: 'c0ffee' } })
        : http(200, { tree: { sha: 'f00d' } });
    });
    const result = await createGhApi(run).getBranchHead(REPO, 'release/v 1');
    expect(result).toEqual({ ok: true, value: { commitSha: 'c0ffee', treeSha: 'f00d' } });
    expect(calls().map((c) => c.args[c.args.length - 1])).toEqual([
      'repos/acme/app/git/ref/heads/release/v%201',
      'repos/acme/app/git/commits/c0ffee',
    ]);
  });

  test('getBranchHead: a missing branch is NOT_FOUND', async () => {
    expect(await createGhApi(() => http(404, {})).getBranchHead(REPO, 'nope')).toMatchObject({ ok: false, kind: 'NOT_FOUND' });
  });

  test('getFile: decodes base64 content at the ref, with the nested path encoded', async () => {
    const { run, calls } = recordingRunner(() =>
      http(200, { type: 'file', encoding: 'base64', content: Buffer.from('{"a":1}\n').toString('base64') }),
    );
    expect(await createGhApi(run).getFile(REPO, 'svc/api/keep.lock', 'release/1')).toEqual({ ok: true, value: '{"a":1}\n' });
    expect(calls()[0].args[calls()[0].args.length - 1]).toBe('repos/acme/app/contents/svc/api/keep.lock?ref=release%2F1');
  });

  test('getFile: 404 means the file does not exist (value null); other failures stay failures', async () => {
    expect(await createGhApi(() => http(404, {})).getFile(REPO, 'keep.lock', 'main')).toEqual({ ok: true, value: null });
    expect(await createGhApi(() => http(500, {})).getFile(REPO, 'keep.lock', 'main')).toMatchObject({ ok: false });
  });

  test('createCommitOnBranch: ONE GraphQL mutation that GitHub commits and signs; every file whole, names and contents as variables', async () => {
    const { run, calls } = recordingRunner(() => http(200, { data: { createCommitOnBranch: { commit: { oid: 'c1' } } } }));
    const result = await createGhApi(run).createCommitOnBranch(REPO, {
      branch: 'capy/x',
      expectedHead: 'head-sha',
      message: 'chore(capy): update keep.lock\n\nCapy branch: dev\nVariables: A',
      files: [
        { path: 'svc/keep.lock', content: '{"a":1}\n' },
        { path: 'web/keep.lock', content: 'ünïcode\n' },
      ],
    });
    expect(result).toEqual({ ok: true, value: { sha: 'c1' } });
    expect(calls()).toHaveLength(1);
    const sent = JSON.parse(calls()[0].stdin ?? '') as { query: string; variables: { input: unknown } };
    expect(sent.query).toContain('createCommitOnBranch(input:$input)');
    // Nothing of the request is written into the query text.
    expect(sent.query).not.toContain('capy/x');
    expect(sent.query).not.toContain('keep.lock');
    expect(sent.variables.input).toEqual({
      branch: { repositoryNameWithOwner: 'acme/app', branchName: 'capy/x' },
      expectedHeadOid: 'head-sha',
      message: { headline: 'chore(capy): update keep.lock', body: 'Capy branch: dev\nVariables: A' },
      fileChanges: {
        additions: [
          { path: 'svc/keep.lock', contents: Buffer.from('{"a":1}\n', 'utf-8').toString('base64') },
          { path: 'web/keep.lock', contents: Buffer.from('ünïcode\n', 'utf-8').toString('base64') },
        ],
      },
    });
  });

  test('createCommitOnBranch: it never builds the commit from a blob, a tree and git/commits (those are unsigned)', async () => {
    const { run, calls } = recordingRunner(() => http(200, { data: { createCommitOnBranch: { commit: { oid: 'c1' } } } }));
    await createGhApi(run).createCommitOnBranch(REPO, { branch: 'b', expectedHead: 'h', message: 'm', files: [{ path: 'keep.lock', content: 'x' }] });
    const endpoints = calls().map((c) => c.args[c.args.length - 1]);
    expect(endpoints).toEqual(['graphql']);
  });

  test('createCommitOnBranch: a commit GitHub refused answers 200 with no commit node: a failed request, whatever the errors say', async () => {
    const refused = (errors: unknown) => createGhApi(() => http(200, { data: { createCommitOnBranch: null }, errors }));
    const params = { branch: 'b', expectedHead: 'h', message: 'm', files: [{ path: 'keep.lock', content: 'x' }] };
    const a = await refused([{ type: 'STALE_DATA', message: 'Expected branch to point to "h"' }]).createCommitOnBranch(REPO, params);
    const b = await refused([{ message: 'zzz' }]).createCommitOnBranch(REPO, params);
    expect(a).toEqual({ ok: false, kind: 'REQUEST_FAILED' });
    expect(b).toEqual(a);
    expect(await createGhApi(() => http(200, {})).createCommitOnBranch(REPO, params)).toEqual({ ok: false, kind: 'REQUEST_FAILED' });
    expect(await createGhApi(() => http(401, {})).createCommitOnBranch(REPO, params)).toEqual({ ok: false, kind: 'GH_UNAVAILABLE', status: 401 });
  });

  test('commitMessageParts: the first line, and the body after the blank line only when there is one', () => {
    expect(commitMessageParts('title')).toEqual({ headline: 'title' });
    expect(commitMessageParts('title\n\n')).toEqual({ headline: 'title' });
    expect(commitMessageParts('title\n\nline one\nline two')).toEqual({ headline: 'title', body: 'line one\nline two' });
  });

  test('deleteRef removes refs/heads/<branch>, encoded per segment; a 204 with no body is success', async () => {
    const { run, calls } = recordingRunner(() => ({ spawned: true, status: 0, stdout: 'HTTP/2.0 204 No Content\r\n\r\n' }));
    expect(await createGhApi(run).deleteRef(REPO, 'capy/keep lock')).toEqual({ ok: true, value: { deleted: true } });
    const [call] = calls();
    expect(call.args[call.args.indexOf('--method') + 1]).toBe('DELETE');
    expect(call.args[call.args.length - 1]).toBe('repos/acme/app/git/refs/heads/capy/keep%20lock');
    expect(call.stdin).toBeUndefined();
    expect(await createGhApi(() => http(422, {})).deleteRef(REPO, 'b')).toEqual({ ok: false, kind: 'REQUEST_FAILED', status: 422 });
  });

  test('createPull returns the html_url', async () => {
    const pull = recordingRunner(() => http(201, { html_url: 'https://github.com/acme/app/pull/7' }));
    expect(await createGhApi(pull.run).createPull(REPO, { title: 't', body: 'b', head: 'h', base: 'main' })).toEqual({
      ok: true,
      value: { url: 'https://github.com/acme/app/pull/7' },
    });
    expect(JSON.parse(pull.calls()[0].stdin ?? '')).toEqual({ title: 't', body: 'b', head: 'h', base: 'main' });
  });

  test('createRef targets refs/heads/<branch>', async () => {
    const { run, calls } = recordingRunner(() => http(201, { ref: 'refs/heads/capy/x' }));
    await createGhApi(run).createRef(REPO, 'capy/x', 'c1');
    expect(JSON.parse(calls()[0].stdin ?? '')).toEqual({ ref: 'refs/heads/capy/x', sha: 'c1' });
  });
});

describe('CAP-955: the calls stacking and restacking use', () => {
  test('listOpenPulls: own-repo heads only, newest first, from tab-separated lines', async () => {
    const { run, calls } = recordingRunner(() => ({ spawned: true, status: 0, stdout: '7\tcapy/setup-a\tmain\t2026-11-29T03:00:00Z\n8\tcapy/keep-lock-b\tcapy/setup-a\t2026-11-29T04:00:00Z\nbad line\n' }));
    const result = await createGhApi(run).listOpenPulls!(REPO);
    expect(result).toEqual({ ok: true, value: [
      { number: 8, head: 'capy/keep-lock-b', base: 'capy/setup-a', createdAt: '2026-11-29T04:00:00Z' },
      { number: 7, head: 'capy/setup-a', base: 'main', createdAt: '2026-11-29T03:00:00Z' },
    ] });
    const args = calls()[0].args;
    expect(args).toContain('--paginate');
    expect(args.join(' ')).toContain('pulls?state=open');
    expect(args[args.indexOf('--jq') + 1]).toContain('== "acme/app"');
  });

  test('getCommit and compareFiles name a rename\'s old path too', async () => {
    const api = createGhApi((args) =>
      args.some((a) => a.includes('/compare/'))
        ? http(200, { files: [{ filename: 'keep.lock' }] })
        : http(200, { parents: [{ sha: 'p1' }], commit: { message: 'm' }, files: [{ filename: 'keep.lock', previous_filename: 'old/keep.lock' }] }),
    );
    expect(await api.getCommit!(REPO, 'c1')).toEqual({ ok: true, value: { parents: ['p1'], message: 'm', files: ['keep.lock', 'old/keep.lock'] } });
    expect(await api.compareFiles!(REPO, 'a', 'b')).toEqual({ ok: true, value: ['keep.lock'] });
  });

  test('updateRef forces with PATCH; updatePullBase sets the base; mergeable null stays null', async () => {
    const { run, calls } = recordingRunner((args) =>
      args.includes('PATCH') && args.some((a) => a.includes('git/refs')) ? http(200, { object: { sha: 'n1' } })
        : args.includes('PATCH') ? http(200, { base: { ref: 'main' } })
          : http(200, { mergeable: null }),
    );
    const api = createGhApi(run);
    expect(await api.updateRef!(REPO, 'capy/x', 'n1')).toEqual({ ok: true, value: { sha: 'n1' } });
    expect(JSON.parse(calls()[0].stdin!)).toEqual({ sha: 'n1', force: true });
    expect(await api.updatePullBase!(REPO, 8, 'main')).toEqual({ ok: true, value: { base: 'main' } });
    expect(JSON.parse(calls()[1].stdin!)).toEqual({ base: 'main' });
    expect(await api.getPullMergeable!(REPO, 8)).toEqual({ ok: true, value: null });
  });
});
