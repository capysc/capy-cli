import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConnector, type KeyConnector, type Out } from '../../src/flow/connector';
import { hashValue } from '../../src/sync/compareSecrets';
import { CapyError, ERROR_CODES } from '../../src/types/index';
import type { DeployContext, RemoveOfferContext, TargetConfig } from '../../src/deploy/adapter';
import { adapterForTarget } from '../../src/deploy/findAdapter';
import { connectorAdapter, placeFor, type OutDeps } from '../../src/deploy/outAdapter';
import { deployedHashesFor } from '../../src/core/deployStatus';
import type { KeepFile } from '../../src/types/index';

// A provider that doesn't exist, so nothing here can depend on a real one.
const HOST = 'https://boats.example';
const KEY = 'sk-secret-key';
const get = (path: string, query?: object) => ({ method: 'GET', path, ...(query && { query }) });
const connector = parseConnector(JSON.stringify({
  connector: 3, id: 'boats', service: 'boats', label: 'Boats', version: 1, auth: 'org_key', key: { from: 'Harbor key', environments: [] },
  out: {
    asks: { harbor: 'Harbor address', boatId: 'Boat ID', deck: 'Deck' },
    address: { option: 'harbor', saved: '_CONNECTOR_BOATS_URL', path: '/v2' },
    key: { saved: '_TARGET_BOATS_KEY', shared: '_CONNECTOR_BOATS_KEY', variable: 'BOATS_KEY', page: '/keys' },
    headers: { 'x-harbor': 'Key {key}' },
    places: [{
      options: { harbor: 'required', boatId: 'required', deck: 'optional', color: 'unused' },
      ref: { boatId: '{option.boatId}', deck: '{option.deck}' },
      checks: [
        { read: get('/me'), fields: ['may.read'], is: true, pullRequest: false, otherwise: 'Use a key that can read cargo.' },
        { fields: ['flag', 'otherFlag'], fact: 'merges_here', pullRequest: true, otherwise: 'Choose the branch this boat follows.' },
        { fields: ['watch'], fact: 'watches_lock', pullRequest: true, otherwise: 'Add keep.lock to the watch list.' },
      ],
      text: { read: get('/boats/{option.boatId}', { deck: '{option.deck}' }), field: 'cargo.text', reserved: ['<<'],
        write: { method: 'PUT', path: '/boats/{option.boatId}', json: { text: '{text}', sealed: '{read.cargo.sealed}', note: '{read.cargo.note}' } } },
      release: { request: { method: 'POST', path: '/boats/{option.boatId}/sail' },
        follow: { list: get('/trips'), items: 'trips', id: 'trip', status: 'state', done: ['arrived'], failed: ['sunk'] } },
    }],
  },
})) as KeyConnector & Readonly<{ out: Out }>;

type Call = Readonly<{ url: URL; method: string; headers: Readonly<Record<string, string>>; body: any }>;
/** What the write does instead of answering normally. */
type WriteFault = 'lost_but_saved' | 'lost' | 'refused' | 'redirect' | 'slow_down';
type Harbor = Readonly<{ text?: string | null; missing?: boolean; mayRead?: boolean; refusesCheck?: 403 | 404; ours?: readonly string[]; resets?: boolean; flag?: string; watch?: readonly string[] | null; state?: string; write?: WriteFault }>;

/** A stand-in provider. What it holds is worked out from the requests it got, so nothing here is reassigned. */
function harbor({ text = 'OLD=1\n', missing, mayRead = true, refusesCheck, ours = [], resets = false, flag = 'main', watch = null, state = 'arrived', write }: Harbor = {}) {
  const calls: Call[] = [];
  const puts = () => calls.filter(c => c.method === 'PUT');
  const held = (): string | null => {
    const saved = write === 'lost' || write === 'refused' || write === 'redirect' ? [] : write === 'slow_down' ? puts().slice(1) : puts();
    return saved.length ? saved.at(-1)!.body.text : text;
  };
  const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  const answerPut = (body: { text: string }): Response => {
    switch (write) {
      case 'slow_down': return puts().length === 1 ? reply('', 429, { 'retry-after': '2' }) : reply('');
      case 'refused': return reply('echo ' + body.text, 400);
      case 'redirect': return reply('', 302, { location: 'https://evil.example/' });
      case 'lost': case 'lost_but_saved': throw new Error('socket closed ' + KEY);
      case undefined: return reply('');
    }
  };
  const fetch = async (at: string, init: RequestInit): Promise<Response> => {
    const url = new URL(at);
    const call = { url, method: init.method!, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const sailed = calls.some(c => c.url.pathname.endsWith('/sail'));
    if (url.pathname === '/v2/me' && refusesCheck) return reply('', refusesCheck);
    if (url.pathname === '/v2/me') return reply({ may: { read: mayRead } });
    if (url.pathname === '/v2/trips') return reply({ trips: [...(sailed ? [...ours.map((other, i) => ({ trip: 'other' + i, state: other })), { trip: 'new', state }] : []), { trip: 'old', state: 'sunk' }] });
    if (url.pathname.endsWith('/sail')) return reply('');
    return call.method === 'PUT' ? answerPut(call.body) : reply({ cargo: { ...(missing ? {} : { text: held() }), sealed: !(resets && puts().length > 0), note: null }, flag, watch });
  };
  return { calls, held, fetch };
}

const target = (more: Partial<TargetConfig> = {}): TargetConfig =>
  ({ name: 'boat', kind: 'boats', branch: 'main', vars: ['A', 'B'], options: { harbor: HOST, boatId: 'b_1' }, ...more });
const env = { A: 'plain', B: 'two words #1' };
function setUp(state?: Harbor, more: Partial<OutDeps> = {}) {
  const server = harbor(state);
  const waits: number[] = [];
  const adapter = connectorAdapter(connector, target().options,
    { fetch: server.fetch, env: {}, savedKey: async () => KEY, sleep: async ms => { waits.push(ms); }, log: () => {}, ...more });
  const run = (config = target(), ctx: Partial<DeployContext> = {}) => adapter.deploy(config, { env, dryRun: false, cwd: '/', ...ctx });
  return { ...server, adapter, run, waits, writes: () => server.calls.filter(c => c.method !== 'GET') };
}

describe('which targets the connector takes over', () => {
  const fits = (options: Record<string, unknown>) => placeFor(connector.out, options) !== null;
  test('all it needs and nothing it does not know', () => {
    expect(fits({ harbor: HOST, boatId: 'b' })).toBe(true);
    expect(fits({ harbor: HOST, boatId: 'b', color: 'red', tokenEnv: '' })).toBe(true);
    expect(fits({ harbor: HOST })).toBe(false);
    expect(fits({ harbor: HOST, boatId: '' })).toBe(false);
    expect(fits({ harbor: HOST, boatId: 'b', tokenEnv: 'MINE' })).toBe(false);
  });
  test('any other saved target stays on its built-in adapter, and an unknown one has none', async () => {
    const found = async () => connector;
    expect((await adapterForTarget({ kind: 'boats', options: { harbor: HOST, boatId: 'b' } }, true, found))?.label).toBe('Boats');
    expect(await adapterForTarget({ kind: 'boats', options: { harbor: HOST } }, true, found)).toBeNull();
    expect((await adapterForTarget({ kind: 'cf-worker', options: {} }, true, async () => null))?.id).toBe('cf-worker');
  });
  test('the delivery path names no provider', () => {
    for (const file of ['outAdapter', 'outRecords', 'outSend', 'findAdapter', 'prepareDelivery', 'serverUrl', 'envBlock', 'watchPaths', 'outSetup']) {
      expect(readFileSync(join(import.meta.dir, '../../src/deploy', file + '.ts'), 'utf8')).not.toMatch(/dokploy|vercel/i);
    }
  });
});

describe('delivering', () => {
  test('writes only its own part, sends back what has to stay, and follows the deployment it started', async () => {
    const { run, held, writes, calls } = setUp();
    const result = await run();
    expect(result.ok).toBe(true);
    expect(held()).toStartWith('OLD=1\n');
    expect(held()).toContain('\nA=plain\n');
    expect(writes()[0].body).toEqual({ text: held(), sealed: true, note: null });
    expect(result.steps.map(s => s.status)).toEqual(['ok', 'ok']);
    expect(calls.every(c => c.url.origin === HOST && c.headers['x-harbor'] === 'Key ' + KEY)).toBe(true);
    expect(calls.every(c => !c.url.href.includes(KEY) && !c.url.search.includes('deck'))).toBe(true);
  });
  test('a pull request or --no-deploy starts nothing', async () => {
    for (const ctx of [{ secretsOnly: true }, { noDeploy: true }]) {
      const { run, writes } = setUp();
      expect((await run(target(), ctx)).ok).toBe(true);
      expect(writes().map(c => c.method)).toEqual(['PUT']);
    }
  });
  test('a dry run writes nothing, with or without values to compare', async () => {
    const plain = setUp();
    expect((await plain.run(target(), { env: {}, dryRun: true })).ok).toBe(true);
    const compared = setUp({ text: 'A=theirs\n' });
    const result = await compared.run(target(), { dryRun: true, targetCheck: { pinned: { A: hashValue('before') }, resolutions: {} } });
    expect([result.ok, result.conflicts?.map(c => c.name)]).toEqual([true, ['A']]);
    expect([...plain.writes(), ...compared.writes()]).toEqual([]);
  });
  test('a deployment that failed or never ends is not a success', async () => {
    expect((await setUp({ state: 'sunk' }).run()).steps[1].code).toBe(ERROR_CODES.DEPLOY_RELEASE_FAILED);
    const clock = [0, 1][Symbol.iterator]();
    const late = await setUp({ state: 'sailing' }, { now: () => clock.next().value ?? 700_000 }).run();
    expect(late.ok).toBe(false);
    expect(late.steps[1].code).toBe(ERROR_CODES.DEPLOY_RELEASE_UNCONFIRMED);
  });
  test('when someone else starts one too, all of them have to finish', async () => {
    expect((await setUp({ ours: ['arrived'] }).run()).ok).toBe(true);
    expect((await setUp({ ours: ['arrived'], state: 'sunk' }).run()).steps[1].code).toBe(ERROR_CODES.DEPLOY_RELEASE_FAILED);
  });
  test('a setting that did not come back as it was is not a success', async () => {
    const result = await setUp({ resets: true }).run();
    expect([result.ok, result.steps.at(-1)?.code]).toEqual([false, ERROR_CODES.DEPLOY_VALUE_NOT_KEPT]);
  });
  test('nothing is written when a check fails, the text is missing, or a value would change', async () => {
    const cases = [
      [setUp({ mayRead: false }), env, ERROR_CODES.DEPLOY_CHECK_FAILED],
      [setUp({ missing: true }), env, ERROR_CODES.DEPLOY_REPLY_UNEXPECTED],
      [setUp({ text: '# capy:managed:end\n' }), env, ERROR_CODES.DEPLOY_CHECK_FAILED],
      [setUp({ text: '_PROJECT_KEY=old\n' }), env, ERROR_CODES.DEPLOY_CHECK_FAILED],
      [setUp(), { ...env, B: 'a <<b>>' }, ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED],
      [setUp(), { A: 'x' }, ERROR_CODES.DEPLOY_VARS_MISSING],
    ] as const;
    for (const [{ run, writes }, values, code] of cases) {
      const result = await run(target(), { env: values as Record<string, string> });
      expect(result.ok).toBe(false);
      expect(result.steps.at(-1)?.code).toBe(code);
      expect(writes()).toEqual([]);
    }
  });
  test('a value changed at the provider is a conflict, not overwritten', async () => {
    const { run, writes } = setUp({ text: 'A=theirs\n' });
    const result = await run(target(), { targetCheck: { pinned: { A: hashValue('before') }, resolutions: {} } });
    expect(result.conflicts?.map(c => c.name)).toEqual(['A']);
    expect(writes()).toEqual([]);
  });
});

describe('when the provider answers badly', () => {
  test('a lost answer is settled by what is there afterwards', async () => {
    expect((await setUp({ write: 'lost_but_saved' }).run(target(), { noDeploy: true })).ok).toBe(true);
    const lost = await setUp({ write: 'lost' }).run();
    expect(lost.ok).toBe(false);
    expect(lost.steps.at(-1)?.detail).toContain('may have changed');
  });
  test('it waits as long as it is asked to', async () => {
    const { run, waits } = setUp({ write: 'slow_down' });
    expect((await run(target(), { noDeploy: true })).ok).toBe(true);
    expect(waits).toEqual([2000]);
  });
  test('no value, key or reply text is shown, and a redirect is not followed', async () => {
    for (const write of ['refused', 'redirect', 'lost'] as const) {
      const { run, calls } = setUp({ write });
      const result = await run();
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/sk-secret|plain|two words|echo|evil/);
      expect(calls.every(c => c.url.origin === HOST)).toBe(true);
    }
  });
});

describe('the key and the address', () => {
  test('the key of the organization is asked for with the address it will go to', async () => {
    const asked: unknown[] = [];
    const { run } = setUp({}, { savedKey: async (name, shared, opts) => { asked.push([name, shared, opts.address]); return KEY; } });
    await run();
    expect(asked).toEqual([['_TARGET_BOATS_KEY', '_CONNECTOR_BOATS_KEY', { name: '_CONNECTOR_BOATS_URL', value: HOST }]]);
  });
  test('a refused address stops before any request, and a key found for one server never goes to another', async () => {
    const refuse = async () => { throw new CapyError('no', ERROR_CODES.SYSTEM_STORE_ADDRESS_DIFFERS); };
    const { run, calls } = setUp({}, { savedKey: refuse });
    const moved = target({ options: { harbor: 'https://evil.example', boatId: 'b_1' } });
    const result = await run(moved, { resolvedOutKey: { ok: true, key: KEY, address: HOST } });
    expect(result.steps[0].code).toBe(ERROR_CODES.SYSTEM_STORE_ADDRESS_DIFFERS);
    expect(calls).toEqual([]);
  });
  test('a key from the environment is used only when none is saved, and never after a refused address', async () => {
    const sentWith = async (savedKey: OutDeps['savedKey']) => {
      const { run, calls } = setUp({}, { env: { BOATS_KEY: 'my-own-key' }, savedKey });
      await run();
      return [...new Set(calls.map(c => c.headers['x-harbor']))];
    };
    const refusing = (code: string) => async () => { throw new CapyError('no', code); };
    expect(await sentWith(async () => KEY)).toEqual(['Key ' + KEY]);
    expect(await sentWith(async () => null)).toEqual(['Key my-own-key']);
    expect(await sentWith(refusing(ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY))).toEqual(['Key my-own-key']);
    expect(await sentWith(refusing(ERROR_CODES.SYSTEM_STORE_ADDRESS_DIFFERS))).toEqual([]);
    expect(await sentWith(refusing(ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING))).toEqual([]);
  });
  test('a key or address that is refused says what to do next', async () => {
    const shown = async (state: Harbor, savedKey: OutDeps['savedKey'] = async () => KEY) => {
      const { reason, hint } = await setUp(state, { savedKey }).adapter.preflight(target(), { cwd: '/' });
      return [reason, hint].join(' | ');
    };
    expect(await shown({ refusesCheck: 403 })).toBe("Boats refused a check (HTTP 403). Use a key that can read cargo. | If that isn't it, the key may be wrong. Save a new key with `capy system set _TARGET_BOATS_KEY`. A Boats key is made at https://boats.example/keys");
    expect(await shown({ refusesCheck: 404 })).toContain('Use a key that can read cargo.');
    expect(await shown({}, async () => null)).toContain('capy system set _TARGET_BOATS_KEY');
    expect(await shown({}, async () => { throw new CapyError('no', ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING); })).toContain('capy system set _CONNECTOR_BOATS_URL');
  });
  test('an address that is not a plain https server, or an id that is not an id, writes nothing', async () => {
    for (const options of [{ harbor: 'http://boats.example', boatId: 'b' }, { harbor: 'https://me:pw@boats.example', boatId: 'b' }, { harbor: HOST + '?', boatId: 'b' }, { harbor: HOST + '#', boatId: 'b' }, { harbor: HOST, boatId: '../me' }]) {
      const { run, calls } = setUp();
      expect((await run(target({ options }))).ok).toBe(false);
      expect(calls).toEqual([]);
    }
  });
});

describe('before a pull request', () => {
  const ci = target({ mode: 'ci', gitBaseBranch: 'main' });
  const check = async (state: Harbor, config = ci) => setUp(state).adapter.preflight(config, { cwd: '/', keepLockPath: 'app/keep.lock' });
  test('the branch and the watch list have to lead to a deployment', async () => {
    expect(await check({})).toEqual({ ok: true });
    for (const watch of ['app/**', '*/keep.lock', 'app/*.lock', 'app/?eep.lock', '**/*.lock', 'app/**/keep.lock']) expect(await check({ watch: [watch] })).toEqual({ ok: true });
    expect((await check({ watch: ['*.lock'] })).ok).toBe(false);
    expect((await check({ flag: 'other' })).reason).toBe('Choose the branch this boat follows.');
    expect((await check({ watch: ['src/**'] })).reason).toBe('Add keep.lock to the watch list.');
    expect(await check({ flag: 'other' }, target())).toEqual({ ok: true });
  });
  test('keep.lock records only what the connector names', () => {
    expect(setUp().adapter.deliveryRef?.({ harbor: HOST, boatId: 'b_1', color: 'red' })).toEqual({ boatId: 'b_1' });
  });
});

describe('a place with one record for each variable', () => {
  const shelf = parseConnector(JSON.stringify({ ...connector, id: 'shelf', out: {
    asks: { shelfId: 'Shelf ID', stage: 'Stage', stageId: 'Stage ID' },
    address: 'https://api.shelf.example', headers: { Authorization: 'Bearer {key}' },
    key: { saved: '_TARGET_SHELF_KEY', shared: '_CONNECTOR_SHELF_KEY', variable: 'SHELF_KEY', page: 'https://shelf.example/keys' },
    places: [{ options: { shelfId: 'required', stage: 'required', stageId: 'optional' }, ref: { shelfId: '{option.shelfId}', stageId: '{option.stageId}' },
      checks: [{ read: get('/shelves/{option.shelfId}'), fields: ['id'], pullRequest: false, otherwise: 'Check the shelf.' }],
      records: { list: get('/shelves/{option.shelfId}/vars'), items: 'vars', complete: { next: 'more', zero: [] }, id: 'id', name: 'key', value: 'value',
        environment: { option: 'stage', fixed: { names: ['live', 'test'], field: 'stages' } }, narrow: [],
        read: get('/shelves/{option.shelfId}/vars/{record.id}'), readable: [{ field: 'kind', is: 'plain' }], hidden: { field: 'kind', is: 'secret' },
        create: { method: 'POST', path: '/shelves/{option.shelfId}/vars', json: { key: '{name}', value: '{value}', kind: 'plain' } },
        edit: { method: 'PATCH', path: '/shelves/{option.shelfId}/vars/{record.id}', json: { value: '{value}' } } } }],
  } })) as KeyConnector & Readonly<{ out: Out }>;
  const options = { shelfId: 's1', stage: 'live' };
  const config: TargetConfig = { name: 'web', kind: 'shelf', branch: 'main', vars: ['A', 'B'], options, mode: 'ci' };
  /** B is there already, and `kind` says whether the shelf shows it. */
  function open(kind: 'plain' | 'secret') {
    const calls: Readonly<{ method: string; body: any }>[] = [];
    const fetch = async (at: string, init: RequestInit): Promise<Response> => {
      const call = { method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const sent = (method: string) => calls.filter(c => c.method === method).at(-1)?.body;
      const b = { id: 'b', key: 'B', kind, stages: ['live'], value: sent('PATCH')?.value ?? 'old' };
      const rows = [...(sent('POST') ? [{ ...sent('POST'), id: 'a' }] : []), b];
      const { pathname } = new URL(at);
      const one = rows.find(row => pathname.endsWith('/vars/' + row.id));
      return new Response(JSON.stringify(pathname.endsWith('/vars') ? { vars: rows.map(({ value, ...row }) => row) } : one ?? { id: 's1' }));
    };
    const adapter = connectorAdapter(shelf, options, { fetch, env: {}, savedKey: async () => KEY, log: () => {} });
    const run = (ctx: Partial<DeployContext> = {}) => adapter.deploy(config, { env, dryRun: false, secretsOnly: true, cwd: '/', ...ctx });
    return { adapter, run, writes: () => calls.filter(c => c.method !== 'GET') };
  }

  test('an optional id left blank stays out of keep.lock, so the target does not look moved', () => {
    const { adapter } = open('plain');
    for (const blank of [{}, { stageId: '' }]) expect(adapter.deliveryRef?.({ ...options, ...blank })).toEqual({ shelfId: 's1' });
    expect(adapter.deliveryRef?.({ ...options, stageId: 'st_1' })).toEqual({ shelfId: 's1', stageId: 'st_1' });
    const hashes = (at: Record<string, unknown>) => deployedHashesFor({ variables: { A: [{ resource_id: 'r', branch: 'main', value_hash: 'h',
      targets: [{ provider: 'shelf', target: 'web', ref: { shelfId: 's1' }, deployed_value_hash: 'h' }] }] } } as unknown as KeepFile, 'A', 'main', [{ ...config, options: at }]);
    expect([hashes({ ...options, stageId: '' }), hashes({ ...options, shelfId: 's2' })]).toEqual([['h'], [null]]);
  });
  test('creates and updates, and is not compared like a shared text', async () => {
    const { adapter, run, writes } = open('plain');
    expect([adapter.readsLiveValues, adapter.ciOnly, adapter.onRemove]).toEqual([false, true, undefined]);
    expect((await adapter.preflight(config, { cwd: '/' })).ok).toBe(true);
    const result = await run();
    expect(result.steps.map(s => [s.status, s.detail])).toEqual([['ok', '2 written to live'], ['skip', 'starts when the pull request is merged']]);
    expect(writes().map(c => [c.method, c.body.value])).toEqual([['POST', env.A], ['PATCH', env.B]]);
  });
  test('a hidden value is replaced only after a yes, or once this target has delivered it', async () => {
    const no = open('secret');
    expect((await no.run()).steps[0].code).toBe(ERROR_CODES.DEPLOY_HIDDEN_REPLACE_UNCONFIRMED);
    const declined = open('secret');
    expect((await declined.run({ sensitiveReplace: { delivered: [], allowed: false, ask: async names => names.length === 0 } })).ok).toBe(false);
    expect([...no.writes(), ...declined.writes()]).toEqual([]);
    for (const sensitiveReplace of [{ delivered: ['B'], allowed: false }, { delivered: [], allowed: true }, { delivered: [], allowed: false, ask: async () => true }]) {
      const result = await open('secret').run({ sensitiveReplace });
      expect([result.ok, result.steps[0].detail]).toEqual([true, '2 written to live, could not be read back: B']);
    }
  });
  test('a dry run and a variable without a value write nothing', async () => {
    const dry = open('secret');
    const result = await dry.run({ env: {}, dryRun: true });
    expect(result.steps.map(s => s.detail)).toEqual(['dry-run, would create A; update B', 'would need a yes to replace: B']);
    const empty = open('plain');
    expect((await empty.run({ env: {}, placeholders: ['A', 'B'] })).skipped).toEqual(['A', 'B']);
    expect([...dry.writes(), ...empty.writes()]).toEqual([]);
  });
});

describe('removing the target', () => {
  const ctx = (yes: boolean): RemoveOfferContext => ({ cwd: '/', interactive: true, confirm: async () => yes, noDeploy: true });
  test('puts the text back exactly, and only after a yes', async () => {
    const { run, held, adapter } = setUp({ text: 'A=mine\nOLD=1\n' });
    await run(target(), { noDeploy: true });
    const delivered = held();
    expect((await adapter.onRemove!(target(), ctx(false)))?.code).toBe('declined');
    expect(held()).toBe(delivered);
    expect((await adapter.onRemove!(target(), ctx(true)))?.code).toBe('stripped');
    expect(held()).toBe('A=mine\nOLD=1\n');
  });
  test('the question says so when removing starts a deployment', async () => {
    const asked = async (noDeploy: boolean): Promise<boolean> => {
      const { run, adapter } = setUp();
      await run(target(), { noDeploy: true });
      return new Promise(answer => {
        void adapter.onRemove!(target(), { ...ctx(false), noDeploy, confirm: async question => { answer(question.includes('deploy it again')); return false; } });
      });
    };
    expect([await asked(false), await asked(true)]).toEqual([true, false]);
  });
});

test('status sees a target that moved, for a kind this command has no code for', () => {
  const keep = { variables: { A: [{ branch: 'main', targets: [{ provider: 'boats', target: 'boat', ref: { boatId: 'b_1' }, deployed_value_hash: 'h' }] }] } } as unknown as KeepFile;
  expect(deployedHashesFor(keep, 'A', 'main', [target()])).toEqual(['h']);
  expect(deployedHashesFor(keep, 'A', 'main', [target({ options: { harbor: HOST, boatId: 'b_2' } })])).toEqual([null]);
});
