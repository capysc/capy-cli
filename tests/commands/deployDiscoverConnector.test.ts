/** `capy deploy <provider> --discover` through a connector, with a provider that doesn't exist. */
import { expect, mock, test } from 'bun:test';
import { runConnectorDiscover, canDiscover, type ConnectorDiscoverIo } from '../../src/commands/deployDiscover/connector';
import { discoveryProvider } from '../../src/commands/deployDiscover/providers';
import { parseConnector, type KeyConnector, type Out } from '../../src/flow/connector';
import { CapyError, ERROR_CODES } from '../../src/types/index';
import { P_API, SENTINEL_CAPY, makeWorld, planFile, writtenBy } from '../helpers/deployDiscoverWorld';

const get = (path: string) => ({ method: 'GET', path });
const file = {
  connector: 3, id: 'boats', service: 'boats', label: 'Boats', version: 1, auth: 'org_key', key: { from: 'Harbor key', environments: [] },
  out: {
    asks: { harbor: 'Harbor address', dock: 'Dock ID', season: 'Season' },
    address: { option: 'harbor', saved: '_CONNECTOR_BOATS_URL', path: '/v2' },
    key: { saved: '_TARGET_BOATS_KEY', shared: '_CONNECTOR_BOATS_KEY', variable: 'BOATS_KEY', page: '/keys' },
    headers: { 'x-harbor': 'Key {key}' },
    places: [{
      options: { harbor: 'required', dock: 'required', season: 'required' }, ref: { dock: '{option.dock}', season: '{option.season}' }, checks: [],
      text: { read: get('/docks/{option.dock}/{option.season}'), field: 'cargo.text', reserved: [], write: { method: 'PUT', path: '/docks/{option.dock}/{option.season}', json: { text: '{text}' } } },
      find: {
        steps: [{ as: 'dock', id: 'code', from: [{ read: get('/docks'), items: 'docks' }] }, { as: 'season', from: [{ in: 'dock.seasons' }] }],
        options: { dock: '{dock.code}', season: '{season.name}' },
        shows: { environment: [{ value: '{season.name}' }], name: [{ value: '{dock.title}' }], owner: [{ value: '{dock.source.org}' }], repo: [{ value: '{dock.source.repo}' }],
          branch: [{ value: '{season.branch}' }], folder: [{ value: '{dock.source.folder}' }], file: [{ value: '{dock.source.file}' }] },
      },
    }],
  },
};
const connector = parseConnector(JSON.stringify(file)) as KeyConnector & Readonly<{ out: Out }>;
const HOST = 'https://boats.example';
const VALUE = 'boats-value-4417';
const docks = [
  { code: 'd1', title: 'Api', source: { org: 'acme', repo: 'backend', folder: 'api', file: 'dock.yml' }, seasons: [{ name: 'production', branch: 'main' }, { name: 'staging', branch: 'staging' }] },
  { code: 'd2', title: 'Image', seasons: [{ name: 'production' }] },
];

function world({ saved = HOST as string | null, admin = true, files = {} as Record<string, string>, world: given = makeWorld() } = {}) {
  const asks = mock((_url: string, _init: RequestInit) => {});
  const set = mock(async (_name: string, _value: string) => {});
  const io: ConnectorDiscoverIo = {
    ...given.io,
    readFile: path => files[path],
    openStore: async () => { if (!admin) throw new CapyError('admins only', ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY); return { get: () => saved, set }; },
    savedAddress: () => undefined,
    deps: { sleep: async () => {}, savedKey: (async () => 'sk-key') as never, fetch: async (url, init) => {
      asks(url, init);
      return Response.json(url.endsWith('/docks') ? { docks } : { cargo: { text: `DATABASE_URL=${VALUE}\nAPI_KEY=${VALUE}\nCAPY_NOT_RESERVED=1\n` } });
    } },
  };
  return { ...given, io, asks, set };
}
const run = (at: ReturnType<typeof world>, opts = {}) => runConnectorDiscover(connector, opts, at.io).then(({ exitCode, body }) => ({ exitCode, body: body as any }));

test('every place is matched with its Capy project, names only', async () => {
  const at = world();
  const { exitCode, body } = await run(at);
  expect(exitCode).toBe(0);
  expect(body.services.map((s: any) => [s.service_id, s.name, s.path, s.branch, s.env_var_names])).toEqual([
    ['d1:production', 'Api', 'api', 'main', ['API_KEY', 'CAPY_NOT_RESERVED', 'DATABASE_URL']], ['d1:staging', 'Api', 'api', 'staging', ['API_KEY', 'CAPY_NOT_RESERVED', 'DATABASE_URL']],
    ['d2:production', 'Image', null, null, ['API_KEY', 'CAPY_NOT_RESERVED', 'DATABASE_URL']]]);
  expect(body.proposals.map((p: any) => [p.project_id, p.branch, p.target.dock, p.target.season, p.target.harbor, p.target.vars])).toEqual([
    [P_API, 'production', 'd1', 'production', HOST, ['API_KEY', 'DATABASE_URL']], [P_API, 'staging', 'd1', 'staging', HOST, ['API_KEY', 'DATABASE_URL']]]);
  expect(body.unresolved.map((u: any) => [u.reason, u.service_id])).toEqual([['SERVICE_HAS_NO_GIT_SOURCE', 'd2:production']]);
  expect(body.next_steps.at(-1).run).toBe('capy deploy boats --discover --plan <file> --dry-run');
  for (const secret of [VALUE, SENTINEL_CAPY, 'sk-key']) expect(JSON.stringify(body)).not.toContain(secret);
  expect(at.asks.mock.calls.every(([url, init]) => url.startsWith(`${HOST}/v2/docks`) && init.method === 'GET')).toBe(true);
});

test('a key saved through the setup is never chosen for the person, because it decides what is listed', async () => {
  const at = world();
  const one = JSON.stringify({ savedKey: 1, key: { service: 'boats', label: 'Main', environment: 'live' }, value: 'sk-key', saved: null });
  const savedKey: NonNullable<NonNullable<ConnectorDiscoverIo['deps']>['savedKey']> = async (_name, _shared, { otherKeys }) =>
    (await otherKeys!({ listNames: () => [{ name: '_CONNECTOR_BOATS_KEY_MAIN' }] as never, get: () => one }))!();
  const { body } = await run({ ...at, io: { ...at.io, deps: { ...at.io.deps, savedKey } } });
  expect(body).toMatchObject({ ok: false, code: ERROR_CODES.SAVED_KEY_CHOICE_REQUIRED });
  expect(JSON.stringify(body)).toContain('Main (live)');
  expect(JSON.stringify(body)).not.toContain('sk-key');
  const wrong = await run({ ...at, io: { ...at.io, deps: { ...at.io.deps, savedKey } } }, { key: 'sk-pasted' });
  expect(wrong.body).toMatchObject({ ok: false, code: ERROR_CODES.SAVED_KEY_NOT_FOUND });
  expect(JSON.stringify(wrong.body)).not.toMatch(/sk-/);
  expect(at.asks).not.toHaveBeenCalled();
  expect((await run({ ...at, io: { ...at.io, deps: { ...at.io.deps, savedKey } } }, { key: 'Main' })).body.services).toHaveLength(3);
});

test('a place that hides its variables says so, instead of looking empty', async () => {
  const at = world();
  const hiding: ConnectorDiscoverIo = { ...at.io, deps: { ...at.io.deps, fetch: async url => Response.json(url.endsWith('/docks') ? { docks } : { cargo: { text: url.includes('/d2/') ? '[hidden]' : '# only a note' } }) } };
  const { body } = await run({ ...at, io: hiding });
  expect(body.notices).toEqual([{ code: ERROR_CODES.DEPLOY_LIST_INCOMPLETE, detail: 'd2:production' }]);
  expect(body.services.map((s: any) => s.env_var_names)).toEqual([[], [], []]);
  expect(JSON.stringify(body)).not.toContain('[hidden]');
});

test('a confirmed plan writes the target, and running it again finds it there', async () => {
  const entry = { project_id: P_API, branch: 'production', service_id: 'd1:production', git_branch: 'main', vars: ['API_KEY'] };
  const files = { 'plan.json': planFile([entry]) };
  const dry = await run(world({ files }), { plan: 'plan.json', dryRun: true });
  expect(dry.body.summary_lines).toEqual([expect.stringContaining('Boats production / Api (main), 1 vars')]);
  const at = world({ files });
  const { body } = await run(at, { plan: 'plan.json', confirm: dry.body.plan_id });
  expect(body.prs.map((p: any) => p.targets)).toEqual([['boats-production']]);
  const written = JSON.stringify(writtenBy(at.github));
  for (const part of ['boats-production', 'd1', 'Boats']) expect(written).toContain(part);
  for (const secret of [VALUE, SENTINEL_CAPY]) expect(written).not.toContain(secret);

  const target = { name: 'mine', kind: 'boats', branch: 'production', vars: ['API_KEY'], options: { harbor: HOST, dock: 'd1', season: 'production' }, mode: 'ci' };
  const already = makeWorld({ repos: { 'acme/backend': { defaultBranch: 'main', branches: ['main', 'staging'], files: { 'api/.capy/deploy.json': JSON.stringify({ version: '1', targets: { mine: target } }) } } } });
  const again = await run(world({ files, world: already }), { plan: 'plan.json', confirm: dry.body.plan_id });
  expect([again.body.prs, again.body.already_configured.map((a: any) => a.target_name)]).toEqual([[], ['mine']]);
});

test('a plan that moved does nothing, not even a read', async () => {
  const at = world({ files: { p: planFile([{ project_id: P_API, branch: 'production', service_id: 'd1:production', git_branch: 'main', vars: ['API_KEY'] }]) } });
  expect((await run(at, { plan: 'p', confirm: 'other' })).body.code).toBe(ERROR_CODES.PLAN_CHANGED);
  expect(at.asks).not.toHaveBeenCalled();
});

test('the address: asked for when unknown, saved once, never on a preview or over another one', async () => {
  const none = await run(world({ saved: null }));
  expect([none.exitCode, none.body.code, none.body.unanswered[0].flag]).toEqual([3, ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING, '--base-url']);
  const first = world({ saved: null });
  expect((await run(first, { baseUrl: `${HOST}/` })).body.saved).toEqual({ base_url: true });
  expect(first.set.mock.calls).toEqual([['_CONNECTOR_BOATS_URL', HOST]]);
  for (const [at, opts, code] of [
    [world({ saved: null }), { baseUrl: HOST, dryRun: true }, 'BASE_URL_NOT_SAVED'],
    [world({ admin: false }), { baseUrl: HOST }, 'BASE_URL_NOT_SAVED'],
    [world({ saved: 'https://other.example' }), { baseUrl: HOST }, 'BASE_URL_DIFFERS_FROM_STORED'],
  ] as const) {
    expect((await run(at, opts)).body.notices.map((n: any) => n.code)).toContain(code);
    expect(at.set).not.toHaveBeenCalled();
  }
  const bad = world({ saved: null });
  expect((await run(bad, { baseUrl: 'http://boats.example' })).body.code).toBe(ERROR_CODES.INVALID_FORMAT);
  expect(bad.asks).not.toHaveBeenCalled();
});

test('a connector lists its own places, and one that can not leaves the built-in operation', async () => {
  const { find: _, ...silent } = file.out.places[0];
  const without = parseConnector(JSON.stringify({ ...file, out: { ...file.out, places: [silent] } })) as typeof connector;
  expect([canDiscover(connector), canDiscover(without)]).toEqual([true, false]);
  expect(await discoveryProvider('boats', false, async () => connector)).toMatchObject({ id: 'boats', acceptsBaseUrl: true });
  expect(await discoveryProvider('boats', false, async () => without)).toBeUndefined();
  expect(await discoveryProvider('vercel', false, async () => null)).toMatchObject({ id: 'vercel', acceptsBaseUrl: false });
});
