/** `capy connect <provider> --discover` from a published connector, with a made-up provider and a real repository. */
import { describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishedImport, type ImportDeps } from '../../src/commands/connectors/published';
import type { ConnectOpts } from '../../src/commands/connectors/registry';
import { parseConnector } from '../../src/flow/connector';

const get = (path: string) => ({ method: 'GET', path });
const place = (kind: string, shows: object, root: boolean) => ({
  options: { harbor: 'required', [`${kind}Id`]: 'required' }, ref: { id: `{option.${kind}Id}` }, checks: [],
  text: { read: get(`/${kind}s/{option.${kind}Id}`), field: 'cargo', reserved: [{ text: '<<' }], write: { method: 'PUT', path: `/${kind}s/{option.${kind}Id}`, json: { cargo: '{text}' } } },
  find: {
    steps: [{ as: 'marina', id: 'code', from: [{ read: get('/marinas') }] }, { as: 'dock', id: 'code', from: [{ in: 'marina.docks' }] }, { as: kind, id: 'code', from: [{ in: `dock.${kind}s` }], one: get(`/${kind}s/{given}`) }],
    options: { [`${kind}Id`]: `{${kind}.code}` },
    shows: { project: [{ value: '{marina.title}' }], environment: [{ value: '{dock.title}' }], name: [{ value: `{${kind}.title}` }], ...shows },
  },
  imports: { fields: { [`${kind}_id`]: `{${kind}.code}`, marina: '{marina.title}' }, flags: { [kind]: kind }, ...(root && { root: true }) },
});
const connectorOf = (repoShown: boolean) => parseConnector(JSON.stringify({
  connector: 3, version: 1, auth: 'org_key', key: { from: 'Key', environments: [] }, id: 'boats', service: 'boats', label: 'Boats',
  out: {
    asks: { harbor: 'Harbor address', boatId: 'Boat ID', raftId: 'Raft ID' }, address: { option: 'harbor', saved: '_CONNECTOR_BOATS_URL', path: '/v2' },
    key: { saved: '_TARGET_BOATS_KEY', shared: '_CONNECTOR_BOATS_KEY', variable: 'BOATS_KEY', page: '/keys' }, headers: { 'x-harbor': '{key}' },
    places: ['boat', 'raft'].map(kind => place(kind, { ...(repoShown && { owner: [{ value: `{${kind}.owner}` }], repo: [{ value: `{${kind}.repo}` }] }), folder: [{ value: `{${kind}.dir}` }] }, kind === 'raft')),
  },
})) as Parameters<typeof publishedImport>[0];

const HARBOR = 'https://boats.example';
const provider = (async (at: string, init: RequestInit) => {
  if (new Headers(init.headers).get('x-harbor') !== 'sk-good') return Response.json({}, { status: 401 });
  const ours = { owner: 'acme', repo: 'fleet' };
  const boat = (code: string) => ({ ...ours, code, title: code, dir: '/apps/web', cargo: 'A=1\nB=<<x>>' });
  const raft = { ...ours, repo: 'barge', code: 'r1', title: 'r1', dir: '/apps/raft', cargo: 'R=1' };
  const { pathname } = new URL(at);
  if (pathname === '/v2/marinas') return Response.json([{ code: 'm1', title: 'Web', docks: [{ code: 'd1', title: 'live', boats: [boat('b1')], rafts: [raft] }, { code: 'd2', title: 'test', boats: [boat('b2')], rafts: [] }] }]);
  return Response.json(pathname.endsWith('r1') ? raft : boat(pathname.split('/').at(-1)!));
}) as unknown as NonNullable<ImportDeps['fetch']>;

/** A folder with the two repositories side by side. */
const repos = (): string => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'capy-published-discovery-')));
  ['fleet', 'barge'].forEach(name => {
    const dir = join(cwd, name);
    mkdirSync(join(dir, 'apps/web'), { recursive: true });
    writeFileSync(join(dir, 'README.md'), 'x');
    [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['remote', 'add', 'origin', `git@github.com:acme/${name}.git`], ['add', '.'], ['commit', '-q', '-m', 'init']]
      .forEach(args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' }));
  });
  return cwd;
};
const set = mock(async (_name: string, _value: string) => {});
const discover = (opts: ConnectOpts, more: ImportDeps = {}) => publishedImport(connectorOf(true), {
  cwd: repos(), fetch: provider, sleep: async () => {}, env: { BOATS_KEY: 'sk-good' }, targets: () => [], checkAddress: async () => {},
  savedKey: (async () => null) as never, openStore: async () => ({ get: () => null, set }), ...more,
})!.discover!({ orgId: 'org_1', userId: 'user_1', serviceClient: { listBranches: async () => [], listProjects: async () => [] } } as never, { nonTty: true, json: true, baseUrl: HARBOR, ...opts });

describe('discovery from a published connector', () => {
  test('a dry run plans every kind of place, by folder, and saves nothing', async () => {
    const outcome = await discover({ dryRun: true });
    expect(outcome).toMatchObject({ ok: true, dryRun: true, notices: [{ code: 'BASE_URL_NOT_SAVED', reason: 'DRY_RUN' }] });
    const folders = outcome.ok ? outcome.plan!.folders : [];
    const envs = (folder: string) => folders.filter(found => found.folder === folder).flatMap(({ environments }) => environments.map(env => [env.environmentName, env.serviceId, env.variableCount, env.skippedCount]));
    expect(envs('apps/web')).toEqual([['live', 'b1', 1, 1], ['test', 'b2', 1, 1]]);
    // A place whose values are for the whole repository ignores the folder it's built from.
    expect(envs('')).toEqual([['live', 'r1', 1, 0]]);
    expect(set).not.toHaveBeenCalled();
  });

  test('without --yes it says what it would run, and names no value', async () => {
    const outcome = await discover({});
    expect(outcome).toMatchObject({ ok: false, code: 'BOATS_CONFIRMATION_REQUIRED' });
    expect(JSON.stringify(outcome)).toContain('capy connect boats --place boat=b1');
    expect(JSON.stringify(outcome)).not.toContain('sk-good');
  });

  test('refusals carry the provider\'s own codes', async () => {
    expect(await discover({ environment: 'nope' })).toMatchObject({ ok: false, code: 'BOATS_ENVIRONMENT_NOT_FOUND' });
    expect(await discover({ named: { kite: 'k1' } })).toMatchObject({ ok: false, code: 'CONNECTOR_OPTION_NOT_APPLICABLE' });
    expect(await discover({}, { env: { BOATS_KEY: 'sk-bad' } })).toMatchObject({ ok: false, code: 'BOATS_AUTH_FAILED' });
  });

  test('it is offered only when places can be matched to a repository', () => {
    expect(publishedImport(connectorOf(true))!.discover).toBeDefined();
    expect(publishedImport(connectorOf(false))!.discover).toBeUndefined();
  });
});
