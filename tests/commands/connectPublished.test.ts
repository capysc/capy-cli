/** `capy connect` through a published connector, with two providers that don't exist. `mock.module()` is process-wide: this file runs isolated. */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const answers = new Map<string, unknown>();
type Question = Readonly<{ name: string; message: string; choices?: readonly Readonly<{ name: string; value: unknown }>[] }>;
const asked = mock(async (questions: readonly Question[]) => Object.fromEntries(questions.map(({ name, message, choices }) => {
  if (!answers.has(message)) throw new Error(`not expected: ${message}`);
  const given = answers.get(message);
  return [name, choices && !Array.isArray(given) ? choices.find(choice => choice.name === given)?.value : given];
})));
mock.module('inquirer', () => ({ default: { prompt: asked } }));

import { placesNamed, publishedImport, type ImportDeps } from '../../src/commands/connectors/published';
import type { ConnectOpts, ImportOutcome } from '../../src/commands/connectors/registry';
import type { TargetConfig } from '../../src/deploy/adapter';
import { MANAGED_BEGIN } from '../../src/deploy/envBlock';
import { parseConnector, type KeyConnector, type Out } from '../../src/flow/connector';
import { CapyError, ERROR_CODES } from '../../src/types/index';

const get = (path: string, query?: object) => ({ method: 'GET', path, ...(query && { query }) });
const read = (value: object) => parseConnector(JSON.stringify({ connector: 3, version: 1, auth: 'org_key', key: { from: 'Key', environments: [] }, ...value })) as KeyConnector & Readonly<{ out: Out }>;

/** Keeps one text for each boat, on the organization's own server. */
const boats = read({
  id: 'boats', service: 'boats', label: 'Boats',
  out: {
    asks: { harbor: 'Harbor address', boatId: 'Boat ID', raftId: 'Raft ID' },
    address: { option: 'harbor', saved: '_CONNECTOR_BOATS_URL', path: '/v2' },
    key: { saved: '_TARGET_BOATS_KEY', shared: '_CONNECTOR_BOATS_KEY', variable: 'BOATS_KEY', page: '/keys' },
    headers: { 'x-harbor': '{key}' },
    places: ['boat', 'raft'].map(kind => ({
      options: { harbor: 'required', [`${kind}Id`]: 'required' }, ref: { id: `{option.${kind}Id}` }, checks: [],
      text: { read: get(`/${kind}s/{option.${kind}Id}`), field: 'cargo', reserved: [{ text: '<<' }, { text: '%%', when: { field: 'rig', is: 'schooner' } }], write: { method: 'PUT', path: `/${kind}s/{option.${kind}Id}`, json: { cargo: '{text}' } } },
      find: { shows: { project: [{ value: '{marina.title}' }], name: [{ value: `{${kind}.title}` }] }, options: { [`${kind}Id`]: `{${kind}.code}` },
        steps: [{ as: 'marina', id: 'code', from: [{ read: get('/marinas') }] }, { as: kind, id: 'code', from: [{ in: `marina.${kind}s` }], one: get(`/${kind}s/{given}`) }] },
      imports: { fields: { [`${kind}_id`]: `{${kind}.code}`, boat_name: `{${kind}.title}`, marina: '{marina.title}' }, flags: { [kind]: kind } },
    })),
  },
});

/** Keeps one record for each variable and environment, at one fixed address. */
const kites = read({
  id: 'kites', service: 'kites', label: 'Kites',
  out: {
    asks: { club: 'Club ID', kite: 'Kite ID', stage: 'Stage' },
    address: 'https://api.kites.example', headers: { authorization: 'Bearer {key}' },
    key: { saved: '_TARGET_KITES_KEY', shared: '_CONNECTOR_KITES_KEY', variable: 'KITES_KEY', page: 'https://kites.example/keys' },
    places: [{
      options: { club: 'optional', kite: 'required', stage: 'required' }, ref: { kite: '{option.kite}' }, checks: [],
      records: {
        list: get('/kites/{option.kite}/vars', { club: '{option.club}' }), items: 'vars', complete: { next: 'more', zero: ['hiddenCount'] }, id: 'uid', name: 'key', value: 'text',
        environment: { option: 'stage', fixed: { names: ['live', 'test'], field: 'stages' } }, narrow: [],
        read: get('/kites/{option.kite}/vars/{record.id}', { club: '{option.club}' }), readable: [{ field: 'shown', is: true }],
        create: { method: 'POST', path: '/kites/{option.kite}/vars', json: { key: '{name}', text: '{value}', stages: ['{option.stage}'] } },
        edit: { method: 'PATCH', path: '/kites/{option.kite}/vars/{record.id}', json: { text: '{value}' } },
        skip: [{ field: 'kind', is: 'system', code: 'system_managed' }], unreadable: [{ field: 'kind', is: 'sealed', code: 'sealed_unreadable' }],
      },
      find: { shows: { account: [{ value: '{club.slug}' }, { value: '{club.title}' }], project: [{ value: '{kite.title}' }], environment: [{ value: '{stage.name}' }] },
        options: { club: '{club.key}', kite: '{kite.id}', stage: '{stage.name}' },
        steps: [{ as: 'club', id: 'key', from: [{ read: get('/clubs') }, { rows: [{ title: 'Your own' }] }], one: get('/clubs/{given}'),
          refused: [{ read: get('/kites/{named.kite}', { clubName: '{given}' }), row: { key: '{reply.owner}', slug: '{given}' } }, { read: get('/kites/{named.kite}', { clubKey: '{given}' }), row: { key: '{reply.owner}' } }] },
          { as: 'kite', id: 'id', from: [{ read: get('/kites', { club: '{club.key}' }) }], one: get('/kites/{given}', { club: '{club.key}' }) },
          { as: 'stage', from: [{ rows: [{ name: 'live' }, { name: 'test' }] }] }] },
      imports: { fields: { kite_id: '{kite.id}', stage: '{stage.name}', record_id: '{record.uid}' }, flags: { club: 'club', project: 'kite' } },
    }],
  },
});

const CARGO = ['PLAIN=one', 'PRICE=$5', `WRAPPED='"x"'`, 'POINTS_AT=<<other.PLAIN>>', 'SAME=same', 'MINE=theirs'].join('\n');
const BOATS = { b1: { code: 'b1', title: 'Gull', cargo: CARGO }, b2: { code: 'b2', title: 'Tern', cargo: null } } as const;
const VARS = [
  { uid: 'v1', key: 'PLAIN', text: 'one', kind: 'open', stages: ['live', 'test'], shown: false }, { uid: 'v2', key: 'PLAIN', text: 'two', kind: 'open', stages: ['live'], shown: false },
  { uid: 'v3', key: 'AUTO', text: 'x', kind: 'system', stages: ['live'], shown: true }, { uid: 'v4', key: 'SEALED', text: '', kind: 'sealed', stages: ['live'], shown: false },
  { uid: 'v5', key: 'MINE', text: '', kind: 'sealed', stages: ['live'], shown: false }, { uid: 'v6', key: 'EMPTY', text: '', kind: 'open', stages: ['live'], shown: true },
  { uid: 'v7', key: 'STUCK', text: 'sk-ciphertext', kind: 'open', stages: ['live'], shown: false }, { uid: 'v8', key: 'TESTING', text: 'only', kind: 'open', stages: ['test'], shown: true },
];
const requests = mock((_line: string) => {});
const settings = new Map<string, unknown>();
const provider = (async (at: string, init: RequestInit) => {
  const { pathname, searchParams } = new URL(at);
  const key = new Headers(init.headers);
  requests(`${init.method ?? 'GET'} ${pathname}${searchParams.size ? `?${searchParams}` : ''}`);
  if ((key.get('x-harbor') ?? key.get('authorization')?.slice(7)) !== 'sk-good') return Response.json({ message: 'sk-good is the real one' }, { status: 401 });
  if (settings.has('status')) return Response.json({}, { status: settings.get('status') as number });
  const [, first, id, , record] = pathname.replace(/^\/v2/, '').split('/');
  if (first === 'marinas') return Response.json([{ code: 'm1', title: 'Web', boats: Object.values(BOATS), rafts: [] }]);
  if (first === 'boats') return id in BOATS ? Response.json(BOATS[id as 'b1']) : Response.json({}, { status: 404 });
  if (first === 'clubs' && id !== undefined) return settings.has('noClub') ? Response.json({}, { status: 403 }) : id === 'c1' || id === 'club-1' ? Response.json({ key: 'c1', slug: 'club-1' }) : Response.json({}, { status: 404 });
  // An ID isn't a name this provider takes, so it answers 400 there.
  if (searchParams.has('clubName') && searchParams.get('clubName') !== 'club-1') return Response.json({}, { status: 400 });
  if (searchParams.has('clubName') || searchParams.has('clubKey')) return id === 'k1' && searchParams.get('clubKey') !== 'c9' ? Response.json({ id: 'k1', title: 'Red', owner: 'c1' }) : Response.json({}, { status: 404 });
  if (first === 'clubs') return Response.json(settings.get('clubs') ?? [{ key: 'c1', slug: 'club-1', title: 'Club' }]);
  if (first !== 'kites') return Response.json({}, { status: 404 });
  if (id === undefined) return Response.json(searchParams.get('club') === 'c1' ? [{ id: 'k1', title: 'Red' }, { id: 'k2', title: 'Blue' }] : []);
  if (!pathname.includes('/vars')) return id === 'k1' ? Response.json({ id: 'k1', title: 'Red' }) : Response.json({}, { status: 404 });
  if (record === undefined) return Response.json({ vars: VARS.map(row => row.shown ? row : { ...row, text: 'hidden' }), ...(settings.get('list') as object | undefined) });
  const row = VARS.find(({ uid }) => uid === record)!;
  return Response.json({ ...row, shown: row.uid !== 'v7' });
}) as unknown as NonNullable<ImportDeps['fetch']>;

const savedKeys = mock(async (_name: string, _fallback: string, _how: unknown): Promise<string> => 'sk-good');
const saves = mock(async (_name: string, _value: string) => {});
const confirmed = mock(async (_message: string, _usual: boolean) => true);
const replaceKey = mock(async (_name: string): Promise<string | null> => 'sk-good');
const HARBOR = 'https://boats.example';
const local = { SAME: 'same', MINE: 'mine', EXTRA: 'extra' };
const target = (name: string, boatId: string): TargetConfig => ({ name, kind: 'boats', branch: 'main', vars: [], options: { harbor: HARBOR, boatId } }) as TargetConfig;
const run = (connector: typeof boats, opts: ConnectOpts, more: ImportDeps & Readonly<{ stored?: string | null }> = {}): Promise<ImportOutcome> => {
  const { stored = HARBOR, ...deps } = more;
  const module = publishedImport(connector, { fetch: provider, sleep: async () => {}, env: {}, now: () => new Date(1_800_000_000_000), targets: () => [], checkAddress: async () => {},
    savedKey: savedKeys as never, openStore: async () => ({ get: () => stored, set: saves }), confirm: confirmed, replaceKey: replaceKey as never, ...deps })!;
  return module.import!({ orgId: 'org_1', branch: 'live', localPlaintext: local } as never, { nonTty: true, ...opts });
};
const atTerminal: ConnectOpts = { nonTty: false };
const code = (outcome: ImportOutcome) => outcome.ok ? 'ok' : outcome.code;
const got = (outcome: ImportOutcome) => outcome.ok ? Object.fromEntries(outcome.imported.map(({ varName, value }) => [varName, value])) : outcome;
const lines = () => requests.mock.calls.map(([line]) => line);
Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
beforeEach(() => { answers.clear(); settings.clear(); [asked, requests, savedKeys, saves, confirmed, replaceKey].forEach(fn => fn.mockClear()); });

describe('a provider that keeps a text', () => {
  test('one request reads a place named by its ID, and nothing is written there', async () => {
    const outcome = await run(boats, { named: { boat: 'b1' } });
    expect(got(outcome)).toEqual({ PLAIN: 'one', PRICE: '$5', WRAPPED: '"x"' });
    expect(new Set(lines())).toEqual(new Set(['GET /v2/boats/b1']));
    expect(outcome).toMatchObject({
      ok: true, source: { kind: 'boat', id: 'b1' }, boatId: 'b1', unchanged: ['SAME'], skipped: [{ name: 'MINE', code: 'IMPORT_CONFLICT_SKIPPED' }],
      warnings: [{ code: 'BOATS_REFERENCE_VALUE', names: ['POINTS_AT'] }, { code: 'BOATS_VALUE_HAS_DOLLAR', names: ['PRICE'] }, { code: 'BOATS_VALUE_QUOTED', names: ['WRAPPED'] },
        { code: 'BOATS_PLAINTEXT_REMAINS', names: ['PLAIN', 'PRICE', 'WRAPPED'] }],
    });
    expect(outcome.ok && outcome.imported[0].entry).toMatchObject({ provider: 'boats', source: 'import', created_at: 1_800_000_000, boat_id: 'b1', boat_name: 'Gull', imported_at: '2027-01-15T08:00:00.000Z' });
    expect(outcome.ok && 'marina' in outcome.imported[0].entry).toBe(false);
  });

  test('--var takes the named ones only, and a dry run says what it would ask', async () => {
    expect(got(await run(boats, { named: { boat: 'b1' }, var: 'PLAIN, NOT_THERE' }))).toEqual({ PLAIN: 'one' });
    const preview = await run(boats, { named: { boat: 'b1' }, dryRun: true });
    expect(preview).toMatchObject({ ok: true, wouldAsk: ['MINE'], unchangedEntries: [], skipped: [] });
    expect(JSON.stringify(preview.ok && preview.warnings)).not.toContain('PLAINTEXT_REMAINS');
  });

  test('--overwrite needs a yes, and never clears a name it could not read', async () => {
    const refused = await run(boats, { named: { boat: 'b1' }, overwrite: true });
    expect(code(refused)).toBe('BOATS_CONFIRMATION_REQUIRED');
    expect(JSON.stringify(refused)).not.toContain('theirs');
    const outcome = await run(boats, { named: { boat: 'b1' }, overwrite: true, yes: true });
    expect(outcome).toMatchObject({ ok: true, cleared: ['EXTRA'], replacedNames: ['MINE'], unchanged: ['SAME'] });
    confirmed.mockResolvedValueOnce(false);
    expect(await run(boats, { ...atTerminal, named: { boat: 'b1' }, overwrite: true })).toMatchObject({ ok: true, imported: [], cleared: [], replacedNames: [] });
  });

  test('refuses what it was not asked clearly, before any request', async () => {
    const codes = await Promise.all([{ named: { sail: 'x' } }, { named: { boat: 'b1', raft: 'r1' } }, { named: { boat: '' } }, { named: { boat: 'b1' }, environment: 'live' },
      { named: { boat: 'b1' }, baseUrl: 'ftp://boats.example' }, {}].map(async opts => code(await run(boats, opts))));
    expect(codes).toEqual([ERROR_CODES.CONNECTOR_OPTION_NOT_APPLICABLE, 'BOATS_SOURCE_AMBIGUOUS', 'BOATS_SETTINGS_MISSING', 'BOATS_ENVIRONMENT_NOT_APPLICABLE', 'BOATS_URL_INVALID', 'BOATS_SETTINGS_MISSING']);
    expect(lines()).toEqual([]);
  });

  test('without a terminal, the form offers flags the command has', async () => {
    const missing = await run(boats, {}, { stored: null });
    expect(missing).toMatchObject({ unanswered: [{ flag: '--base-url' }, { flag: '--place boat', alternative: '--place raft' }] });
    expect(JSON.stringify(missing)).toContain('--base-url <base_url> --place <source>=<service_id>');
    const several = await run(boats, {}, { targets: () => [target('one', 'b1'), target('two', 'b2')] });
    expect(code(several)).toBe('BOATS_TARGET_AMBIGUOUS');
    expect(JSON.stringify(several)).toContain(`--base-url ${HARBOR} --place boat=b2`);
  });

  test('the only saved target is used, with its own address', async () => {
    expect(await run(boats, {}, { targets: () => [target('one', 'b1')], stored: 'https://other.example' })).toMatchObject({ ok: true, source: { id: 'b1' } });
  });

  test('at a terminal, a person can type the address and choose from the list. The address is saved once it worked', async () => {
    answers.set('Harbor address:', `${HARBOR}/`).set('What to import from in Boats:', 'boat').set('Its ID in Boats, or press Enter to choose from a list:', '')
      .set('Choose one in Web:', 'Gull').set('Which variables to import from Boats:', ['PLAIN']);
    const outcome = await run(boats, atTerminal, { stored: null });
    expect(got(outcome)).toEqual({ PLAIN: 'one' });
    expect(outcome.ok && outcome.imported[0].entry).toMatchObject({ boat_id: 'b1', marina: 'Web' });
    expect(saves.mock.calls).toEqual([['_CONNECTOR_BOATS_URL', HARBOR]]);
  });

  test('asks the store for the shared key first, and passes on why it gave none', async () => {
    await run(boats, { named: { boat: 'b1' } });
    expect(savedKeys.mock.calls[0].slice(0, 2)).toEqual(['_CONNECTOR_BOATS_KEY', '_TARGET_BOATS_KEY']);
    expect(savedKeys.mock.calls[0][2]).toMatchObject({ missingWithFallbackCode: 'BOATS_CONNECTOR_KEY_MISSING' });
    // Only an address the person gave just now may be used before one is saved.
    await run(boats, { named: { boat: 'b1' }, baseUrl: HARBOR });
    expect(savedKeys.mock.calls.map(([, , how]) => (how as { address: object }).address)).toEqual([
      { name: '_CONNECTOR_BOATS_URL', value: HARBOR }, { name: '_CONNECTOR_BOATS_URL', value: HARBOR, approved: true }]);
    savedKeys.mockRejectedValueOnce(new CapyError('Only an admin can.', ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY));
    expect(code(await run(boats, { named: { boat: 'b1' } }))).toBe(ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY);
  });

  test('a key saved through the setup is never chosen for the person, even the only one', async () => {
    const one = JSON.stringify({ savedKey: 1, key: { service: 'boats', label: 'Main', environment: 'live' }, value: 'sk-good', saved: null });
    const fromSetup: ImportDeps = { savedKey: async (_name, _shared, { otherKeys }) =>
      (await otherKeys!({ listNames: () => [{ name: '_CONNECTOR_BOATS_KEY_MAIN' }] as never, get: () => one }))!() };
    const stopped = await run(boats, { named: { boat: 'b1' } }, fromSetup);
    expect(code(stopped)).toBe(ERROR_CODES.SAVED_KEY_CHOICE_REQUIRED);
    expect(JSON.stringify(stopped)).toContain('Main (live)');
    expect(JSON.stringify(stopped)).not.toContain('sk-');
    expect(lines()).toEqual([]);
    const wrong = await run(boats, { named: { boat: 'b1' }, key: 'sk-pasted' }, fromSetup);
    expect(code(wrong)).toBe(ERROR_CODES.SAVED_KEY_NOT_FOUND);
    expect(JSON.stringify(wrong)).not.toContain('sk-');
    expect(await run(boats, { named: { boat: 'b1' }, key: 'Main' }, fromSetup)).toMatchObject({ ok: true });
    answers.set('Which boats key:', 'Main (live)');
    answers.set('Which variables to import from Boats:', ['PLAIN']);
    expect(got(await run(boats, { ...atTerminal, named: { boat: 'b1' } }, fromSetup))).toEqual({ PLAIN: 'one' });
  });

  test('what the provider says becomes a code, and its own words and the key stay out', async () => {
    savedKeys.mockResolvedValueOnce('sk-old');
    const rejected = await run(boats, { named: { boat: 'b1' } });
    expect(rejected).toMatchObject({ ok: false, code: 'BOATS_AUTH_FAILED', link: { url: `${HARBOR}/keys` } });
    expect(JSON.stringify(rejected)).not.toContain('sk-');
    expect(code(await run(boats, { named: { boat: 'nope' } }))).toBe('BOATS_BOAT_NOT_FOUND');
    settings.set('status', 429);
    expect(code(await run(boats, { named: { boat: 'b1' } }))).toBe('BOATS_RATE_LIMITED');
    settings.set('status', 500);
    expect(code(await run(boats, { named: { boat: 'b1' } }))).toBe('BOATS_API_ERROR');
  });

  test('at a terminal, a key that stopped working can be replaced on the spot', async () => {
    answers.set('Which variables to import from Boats:', ['PLAIN']);
    savedKeys.mockResolvedValueOnce('sk-old');
    expect(got(await run(boats, { ...atTerminal, named: { boat: 'b1' } }))).toEqual({ PLAIN: 'one' });
    expect(replaceKey.mock.calls[0][0]).toBe('_CONNECTOR_BOATS_KEY');
  });

  test('stops when the lines Capy wrote there can no longer be told apart', async () => {
    const broken = (async () => Response.json({ code: 'b1', title: 'Gull', cargo: `A=1\n${MANAGED_BEGIN}\nB=2` })) as never;
    expect(code(await run(boats, { named: { boat: 'b1' }, overwrite: true, yes: true }, { fetch: broken }))).toBe('BOATS_LIST_INCOMPLETE');
  });
});

describe('values the provider hides', () => {
  test('a text with no readable variable stops the import, and an empty one does not', async () => {
    const holding = (cargo: string) => run(boats, { named: { boat: 'b1' }, overwrite: true, yes: true }, { fetch: (async () => Response.json({ code: 'b1', title: 'Gull', cargo })) as never });
    expect(code(await holding('[hidden]'))).toBe('BOATS_LIST_INCOMPLETE');
    expect(code(await holding('# only a note'))).toBe('ok');
  });
  test('a value only some places fill in is named and left out only there', async () => {
    const from = (rig: string) => run(boats, { named: { boat: 'b1' } }, { fetch: (async () => Response.json({ code: 'b1', title: 'Gull', rig, cargo: 'PLAIN=one\nFILLED=a%%b' })) as never });
    expect(got(await from('sloop'))).toEqual({ PLAIN: 'one', FILLED: 'a%%b' });
    const filled = await from('schooner');
    expect(got(filled)).toEqual({ PLAIN: 'one' });
    expect(filled.ok && filled.warnings).toContainEqual({ code: 'BOATS_REFERENCE_VALUE', names: ['FILLED'] });
  });
  test('a record that arrives empty because it is hidden is not called empty', async () => {
    const blank = (async (at: string, init: RequestInit) => new URL(at).pathname.endsWith('/vars/v7') ? Response.json({ uid: 'v7', key: 'STUCK', text: '', shown: false }) : provider(at, init)) as never;
    expect(await run(kites, { named: { project: 'Red' } }, { fetch: blank })).toMatchObject({ placeholders: [{ name: 'SEALED' }, { name: 'STUCK', code: 'value_not_decrypted' }] });
  });
});

describe('a provider that keeps records', () => {
  test('takes the only account, and the environment named like the branch', async () => {
    const outcome = await run(kites, { named: { project: 'Red' } });
    expect(got(outcome)).toEqual({ PLAIN: 'one' });
    expect(outcome).toMatchObject({
      source: { kind: 'project', id: 'k1' }, placeholders: [{ name: 'SEALED', code: 'sealed_unreadable', provider: 'kites' }, { name: 'STUCK', code: 'value_not_decrypted', provider: 'kites' }],
      kept: [{ name: 'MINE', code: ERROR_CODES.CAPY_VALUE_KEPT, reason: 'sealed_unreadable' }], warnings: [],
      skipped: [{ name: 'AUTO', code: 'system_managed' }, { name: 'PLAIN', code: 'duplicate_key' }, { name: 'EMPTY', code: 'empty_value' }],
    });
    expect(outcome.ok && outcome.imported[0].entry).toMatchObject({ provider: 'kites', kite_id: 'k1', stage: 'live', record_id: 'v1' });
    expect(JSON.stringify(outcome)).not.toContain('sk-ciphertext');
    expect(lines().every(line => line.startsWith('GET '))).toBe(true);
  });

  test('--environment picks another one, by name', async () => {
    expect(got(await run(kites, { named: { project: 'k1', club: 'club-1' }, environment: 'test' }))).toEqual({ PLAIN: 'one', TESTING: 'only' });
    const wrong = await run(kites, { named: { project: 'k1' }, environment: 'nowhere' });
    expect(code(wrong)).toBe('KITES_ENVIRONMENT_NOT_FOUND');
  });

  test('nobody to ask: says which one is open, and with what flag', async () => {
    expect(code(await run(kites, {}))).toBe('KITES_PROJECT_REQUIRED');
    settings.set('clubs', [{ key: 'c1', slug: 'club-1' }, { key: 'c2', slug: 'club-2' }]);
    const open = await run(kites, { named: { project: 'k1' } });
    expect(code(open)).toBe('KITES_CLUB_REQUIRED');
    expect(JSON.stringify(open)).toContain('--place club=<choice>');
    expect(code(await run(kites, { named: { project: 'Green', club: 'c1' } }))).toBe('KITES_PROJECT_NOT_FOUND');
  });

  test('a key that may not read the club itself still imports, by the name or the ID of the club', async () => {
    settings.set('noClub', true);
    const byName = await run(kites, { named: { project: 'k1', club: 'club-1' }, environment: 'test' });
    expect(got(byName)).toEqual({ PLAIN: 'one', TESTING: 'only' });
    expect(lines()).toContain('GET /kites/k1/vars?club=c1');
    expect(got(await run(kites, { named: { project: 'k1', club: 'c1' }, environment: 'test' }))).toEqual({ PLAIN: 'one', TESTING: 'only' });
    expect(lines().some(line => line === 'GET /clubs')).toBe(false);
    // Nothing the provider said gives the club's ID, so what was typed is never taken for one.
    expect(code(await run(kites, { named: { project: 'k1', club: 'c9' } }))).toBe('KITES_AUTH_FAILED');
    expect(lines().some(line => line.includes('club=c9'))).toBe(false);
  });

  test('a refusal that may be about access says so, and a rejected key does not', async () => {
    settings.set('status', 403);
    const refused = await run(kites, { named: { project: 'k1', club: 'c1' } });
    expect(refused).toMatchObject({ ok: false, code: 'KITES_AUTH_FAILED', message: 'Kites refused the key (HTTP 403). It may be wrong, or it may not have access to this project.' });
    expect(!refused.ok && refused.remedy).toStartWith("Use a key that has access to what you're importing.\n");
    expect(!refused.ok && refused.remedy).not.toContain('--project');
    // The lists can be refused to a key that may still read one project.
    answers.set('Its ID in Kites, or press Enter to choose from a list:', '');
    confirmed.mockResolvedValueOnce(false);
    const unnamed = await run(kites, atTerminal);
    expect(unnamed).toMatchObject({ code: 'KITES_AUTH_FAILED', message: expect.stringContaining('everything that has to be read') });
    expect(!unnamed.ok && unnamed.remedy).toContain('Or name what to import: capy connect kites --project <id>\n');
    settings.set('status', 401);
    const wrong = await run(kites, { named: { project: 'k1', club: 'c1' } });
    expect(wrong).toMatchObject({ ok: false, code: 'KITES_AUTH_FAILED', message: "Kites didn't accept the key (HTTP 401)." });
  });

  test('a list that is not complete stops the import', async () => {
    const codes = await Promise.all([{ more: 'page2' }, { hiddenCount: 3 }].map(async list => {
      const partial = (async (at: string, init: RequestInit) => at.endsWith('/vars?club=c1') ? Response.json({ vars: VARS, ...list }) : provider(at, init)) as never;
      return code(await run(kites, { named: { project: 'k1' }, overwrite: true, yes: true }, { fetch: partial }));
    }));
    expect(codes).toEqual(['KITES_LIST_INCOMPLETE', 'KITES_LIST_INCOMPLETE']);
  });
});

test('every flag that names a place is read, and one without a value is kept to be refused', () => {
  expect(placesNamed({ application: 'a1', team: undefined, place: ['boat=b=1', 'raft'] })).toEqual({ application: 'a1', boat: 'b=1', raft: '' });
  expect(publishedImport({ ...boats, out: { ...boats.out, places: boats.out.places.map(({ imports: _, ...place }) => place) } })).toBeNull();
});
