/** Listing and picking places, with a provider that doesn't exist. `mock.module()` is process-wide: this file runs isolated. */
import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { parseConnector, type KeyConnector, type Out } from '../../src/flow/connector';
import { CapyError, ERROR_CODES } from '../../src/types/index';

const answers = new Map<string, unknown>();
type Question = Readonly<{ name: string; message: string; default?: unknown; choices?: readonly Readonly<{ name: string; value: unknown }>[] }>;
const asked = mock(async (questions: readonly Question[]) => Object.fromEntries(questions.map(q => {
  const given = answers.get(q.name === 'row' ? q.message : q.name);
  return [q.name, q.choices ? q.choices.find(c => c.name === given)?.value : given ?? q.default ?? ''];
})));
mock.module('inquirer', () => ({ default: { prompt: asked } }));
const savedKey = mock(async (_name: string, _shared: string, opts: { address: { approved?: boolean } }): Promise<string> => {
  if (!opts.address.approved) throw new CapyError('no address is saved', ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING);
  return 'sk-key';
});
const saveAddress = mock(async (_name: string, _value: string) => {});
const openSystemStore = mock(async () => {
  if (answers.get('store') === 'closed') throw new CapyError('x', ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY);
  if (answers.get('store') === 'down') throw new TypeError('no network');
  return { get: () => answers.get('stored') ?? null, set: saveAddress };
});
mock.module('../../src/system/systemStore', () => ({ getDirectionalConnectorSecret: savedKey, openSystemStore }));

import { findAll, optionsOf, shownOf } from '../../src/deploy/outFind';
import { outSender } from '../../src/deploy/outSend';
import { adapterForSetup } from '../../src/deploy/findAdapter';
import { setUpTarget } from '../../src/deploy/outSetup';

const get = (path: string, query?: object) => ({ method: 'GET', path, ...(query && { query }) });
const text = (what: string) => ({ read: get(`/${what}/{option.id}`), field: 'cargo', reserved: [], write: { method: 'PUT', path: `/${what}/{option.id}`, json: { cargo: '{text}' } } });
const shows = { account: [{ value: '{club.slug}' }, { value: '{club.title}' }], project: [{ value: '{marina.title}' }] };
const steps = [
  { as: 'club', id: 'key', from: [{ read: get('/clubs', { size: '2' }), items: 'clubs', next: { field: 'page.after', query: 'after' } }, { rows: [{ title: 'Your own' }] }] },
  { as: 'marina', id: 'code', from: [{ read: get('/marinas', { club: '{club.key}' }) }] },
];
const connector = parseConnector(JSON.stringify({
  connector: 3, id: 'boats', service: 'boats', label: 'Boats', version: 1, auth: 'org_key', key: { from: 'Harbor key', environments: [] },
  out: {
    asks: { harbor: 'Harbor address', id: 'Boat ID', club: 'Club ID', season: 'Season', fleet: 'Fleet ID', deck: 'Deck' },
    address: { option: 'harbor', saved: '_CONNECTOR_BOATS_URL', path: '/v2' },
    key: { saved: '_TARGET_BOATS_KEY', shared: '_CONNECTOR_BOATS_KEY', variable: 'BOATS_KEY', page: '/keys' },
    headers: { 'x-harbor': 'Key {key}' },
    places: [{
      options: { harbor: 'required', id: 'required', club: 'optional', season: 'required', deck: 'optional' }, ref: { id: '{option.id}' }, checks: [], text: text('boats'),
      find: { shows: { ...shows, environment: [{ value: '{season.name}' }], name: [{ value: '{berth.boat.title}' }], branch: [{ value: '{detail.git.ref}', when: { field: 'detail.git.host', is: 'hub' } }] },
        options: { id: '{berth.boat.id}', club: '{club.key}', season: '{season.name}' },
        steps: [...steps, { as: 'berth', from: [{ in: 'marina.berths' }] }, { as: 'detail', from: [{ read: get('/boats/{berth.boat.id}') }] },
          { as: 'season', from: [{ rows: [{ name: 'summer' }] }, { rows: [{ name: 'winter' }], onlyWhenAlone: true }] }] },
    }, {
      options: { harbor: 'required', fleet: 'required' }, ref: { fleet: '{option.fleet}' }, checks: [],
      text: { ...text('fleets'), read: get('/fleets/{option.fleet}'), write: { method: 'PUT', path: '/fleets/{option.fleet}', json: { cargo: '{text}' } } },
      find: { shows: { ...shows, name: [{ value: '{fleet.id}' }] }, options: { fleet: '{fleet.id}' }, steps: [...steps, { as: 'fleet', id: 'id', from: [{ in: 'marina.fleets' }] }] },
    }],
  },
})) as KeyConnector & Readonly<{ out: Out }>;

const club = (n: number) => ({ key: 'c' + n, slug: 'club-' + n });
/** Both clubs have a marina called Web, and the person's own account lists one of them again. */
const MARINAS: Readonly<Record<string, readonly object[]>> = {
  c1: [{ code: 'm1', title: 'web', berths: [{ boat: { id: 'b1', title: 'Gull' } }, { boat: { id: 'b2', title: 'Tern\u001b[2J' } }], fleets: [{ id: 'f1' }] }],
  c2: [], c3: [{ code: 'm3', title: 'web', berths: [{ boat: { id: 'b3', title: 'Auk' } }], fleets: [] }],
};
const asks = mock((_url: URL, _init: RequestInit) => {});
globalThis.fetch = (async (at: string, init: RequestInit) => {
  const url = new URL(at);
  asks(url, init);
  const [after, fault] = [url.searchParams.get('after'), answers.get('fault')];
  if (url.pathname === '/v2/clubs') return Response.json(fault === 'shape' ? { other: [] } : after === '2' && fault !== 'loops' ? { clubs: [club(3)], page: { after: null } } : { clubs: [club(1), club(2)], page: { after: 2 } });
  if (url.pathname === '/v2/marinas') return Response.json(url.searchParams.get('club') === 'c1' && answers.get('marinas') || MARINAS[url.searchParams.get('club') ?? 'c1']);
  if (fault === 'refused') return Response.json({}, { status: 403 });
  return Response.json({ cargo: 'A=secret-value', git: { host: url.pathname.endsWith('b1') ? 'hub' : 'lab', ref: 'main' } });
}) as never;
const HOST = 'https://boats.example';
const send = outSender(connector.out, { harbor: HOST }, 'sk-key', { sleep: async () => {} });
const [boats] = connector.out.places;
const setUp = (existingOpts: Record<string, string> = {}, readOnly = false) => setUpTarget(connector, { existingOpts, orgId: 'org_1', readOnly }, true);
const messages = () => asked.mock.calls.flatMap(([all]) => all.map(q => q.message));
beforeEach(() => { answers.clear(); asked.mockClear(); asks.mockClear(); saveAddress.mockClear(); answers.set('harbor', HOST).set('send', true).set('use', true); });

test('every page, every account and every row is listed once, without anything the connector does not name', async () => {
  const found = await findAll(boats.find!, send);
  expect(found.map(trail => [optionsOf(boats.find!, trail), trail.onlyWhenAlone])).toEqual(['b1', 'b2', 'b3'].flatMap(id => [['summer', false], ['winter', true]].map(([season, alone]) =>
    [{ id, club: id === 'b3' ? 'c3' : 'c1', season }, alone])) as never);
  expect(shownOf(boats.find!, found[0])).toEqual({ account: 'club-1', project: 'web', environment: 'summer', name: 'Gull', branch: 'main' });
  expect(shownOf(boats.find!, found[2]).branch).toBeUndefined();
  expect(JSON.stringify(found.map(trail => shownOf(boats.find!, trail)))).not.toContain('secret-value');
  expect(asks.mock.calls.every(([url, init]) => url.origin === HOST && init.method === 'GET')).toBe(true);
});
test('a list that never ends or has another shape stops instead of looking complete', async () => {
  answers.set('fault', 'loops');
  await expect(findAll(boats.find!, send)).rejects.toMatchObject({ code: ERROR_CODES.DEPLOY_LIST_INCOMPLETE });
  answers.set('fault', 'shape');
  await expect(findAll(boats.find!, send)).rejects.toMatchObject({ code: ERROR_CODES.DEPLOY_REPLY_UNEXPECTED });
});
test('a link leads to the place in its own account, and what it does not say is asked', async () => {
  answers.set('link', 'https://boats.example/club-3/web/b3').set('Choose one in club-3 / web / Auk:', 'summer');
  answers.set('place', 'Boat ID, Season').set('deck', ' 2 ');
  expect(await setUp()).toEqual({ options: { harbor: HOST, id: 'b3', club: 'c3', season: 'summer', deck: '2' } });
  expect(messages()).toContain('Deliver to club-3 / web / summer / Auk?');
  expect(messages().filter(m => m.startsWith('Capy will send'))).toEqual(['Capy will send your Boats key to boats.example to list what is there. Continue?']);
});
test('a link to an account this key cannot see never takes a project of the same name', async () => {
  answers.set('link', 'https://boats.example/club-9/web').set('place', 'Fleet ID').set('Choose one:', 'club-1');
  expect(await setUp()).toEqual({ options: { harbor: HOST, fleet: 'f1' } });
  expect(messages()).toContain('Choose one:');
});
test('a link that leads all the way asks nothing but to confirm, and part of a name is no match', async () => {
  answers.set('link', 'https://boats.example/club-1/web/f1?tab=env');
  expect(await setUp()).toEqual({ options: { harbor: HOST, fleet: 'f1' } });
  expect(messages()).toHaveLength(4);
  answers.set('link', 'https://boats.example/club-1/web-old/f1').set('place', 'Fleet ID').set('Choose one in club-1:', 'web');
  asked.mockClear();
  await setUp();
  expect(messages()).toContain('Which setting names the place in Boats?');
});
test('the list is asked one step at a time, reads only what was picked, and prints no control characters', async () => {
  answers.set('place', 'Boat ID, Season').set('Choose one:', 'club-1').set('Choose one in club-1 / web:', 'Gull').set('Choose one in club-1 / web / Gull:', 'winter');
  expect(await setUp()).toEqual({ options: { harbor: HOST, id: 'b1', club: 'c1', season: 'winter' }, productionBranch: 'main' });
  expect(asks.mock.calls.map(([url]) => url.pathname + url.search)).toEqual(['/v2/clubs?size=2', '/v2/clubs?size=2&after=2', '/v2/marinas?club=c1', '/v2/boats/b1']);
  expect(asked.mock.calls.flatMap(([all]) => all).flatMap(q => q.choices ?? []).map(c => c.name)).toContain('Tern[2J');
});
test('without a list the settings are typed, and a refused address never gets the key', async () => {
  answers.set('send', false).set('place', 'Fleet ID').set('fleet', 'f7');
  expect(await setUp()).toEqual({ options: { harbor: HOST, fleet: 'f7' } });
  expect(asks).not.toHaveBeenCalled();
  answers.set('send', true);
  answers.set('fault', 'shape');
  expect(await setUp()).toEqual({ options: { harbor: HOST, fleet: 'f7' } });
  // A saved target is edited as its settings.
  asked.mockClear();
  await setUp({ harbor: HOST, fleet: 'f1' });
  expect(messages()).not.toContain('Paste its link from Boats, or press Enter to choose from a list:');
});
test('a later list that can not be read keeps what was picked, as answers to the typed questions', async () => {
  answers.set('fault', 'refused').set('link', 'https://boats.example/club-3/web/b3').set('place', 'Boat ID, Season').set('season', 'summer').set('club', true);
  expect(await setUp()).toEqual({ options: { harbor: HOST, id: 'b3', club: 'c3', season: 'summer' } });
  expect(messages().filter(m => m === 'Which setting names the place in Boats?')).toHaveLength(1);
});
test('one part of a link names one step only', async () => {
  answers.set('link', 'https://boats.example/club-1/gone').set('place', 'Fleet ID').set('Choose one in club-1:', 'web');
  const twin = MARINAS.c1.concat({ code: 'm9', title: 'club-1', berths: [], fleets: [{ id: 'f9' }] });
  answers.set('marinas', twin);
  expect((await setUp()).options).toEqual({ harbor: HOST, fleet: 'f1' });
  answers.set('link', 'https://boats.example/club-1/club-1/f9');
  expect((await setUp()).options).toEqual({ harbor: HOST, fleet: 'f9' });
});
test('the first address typed is saved for the organization, and nothing else ever replaces or saves one', async () => {
  const said = spyOn(console, 'error').mockImplementation(() => {});
  const run = async (state: Readonly<Record<string, unknown>>, existing: Record<string, string> = {}, readOnly = false) => {
    said.mockClear(); saveAddress.mockClear();
    ['stored', 'store'].forEach(name => answers.delete(name));
    Object.entries({ link: 'https://boats.example/club-1/web/f1', ...state }).forEach(([name, value]) => answers.set(name, value));
    const { options } = await setUp(existing, readOnly);
    expect(options).toMatchObject({ harbor: HOST, fleet: 'f1' });
    return [saveAddress.mock.calls, said.mock.calls.map(([line]) => String(line).replace(/\u001b\[\d+m/g, ''))];
  };
  expect(await run({})).toEqual([[['_CONNECTOR_BOATS_URL', HOST]], ['Saved the Boats address for your organization.']]);
  expect(await run({}, {}, true)).toEqual([[], []]);
  expect(await run({ stored: 'https://other.example' })).toEqual([[], []]);
  expect(await run({ store: 'closed' })).toEqual([[], ['Not saved for your organization: only admins can save the Boats address.']]);
  expect(await run({ store: 'down' })).toEqual([[], []]);
  expect(await run({ place: 'Fleet ID', fleet: 'f1' }, { harbor: HOST, fleet: 'f1' })).toEqual([[], []]);
  said.mockRestore();
});
test('the saved address is the suggestion, and pressing Enter keeps it', async () => {
  answers.delete('harbor');
  answers.set('stored', HOST).set('link', 'https://boats.example/club-1/web/f1');
  expect(await setUp()).toEqual({ options: { harbor: HOST, fleet: 'f1' } });
  expect(saveAddress).not.toHaveBeenCalled();
});
test('the connector sets up what it can list or hold, and the built-in adapter keeps the rest', async () => {
  // Stands in for a provider that has both: only the ID matters to the choice.
  const both = { ...connector, id: 'cf-worker' };
  const setsUp = async (options: Record<string, string>, found: typeof connector | null = both) => (await adapterForSetup({ kind: 'cf-worker', options }, true, async () => found))?.label;
  const builtIn = await setsUp({}, null);
  expect(builtIn).not.toBe('Boats');
  expect(await setsUp({})).toBe('Boats');
  expect(await setsUp({ harbor: HOST, fleet: 'f1' })).toBe('Boats');
  expect(await setsUp({ harbor: HOST, fleet: 'f1', other: 'x' })).toBe(builtIn!);
  const [listed, unlisted] = connector.out.places;
  expect(await setsUp({}, { ...both, out: { ...connector.out, places: [listed, { ...unlisted, find: undefined }] } })).toBe(builtIn!);
  const adapter = await adapterForSetup({ kind: 'cf-worker', options: {} }, true, async () => both);
  expect(adapter!.presumeVars!({ buildTime: ['PUBLIC_B'], runtime: ['A'] })).toEqual(['A', 'PUBLIC_B']);
});
