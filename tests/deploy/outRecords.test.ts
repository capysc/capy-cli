/** Delivery to a made-up provider that keeps one record for each variable. No network. */
import { describe, expect, test } from 'bun:test';
import type { OutRequest, RecordDelivery } from '../../src/flow/connector';
import { applyRecords, planRecords, type RecordTarget } from '../../src/deploy/outRecords';
import { OutFailure, type OutSend } from '../../src/deploy/outSend';
import { ERROR_CODES } from '../../src/types/index';

type Row = Readonly<Record<string, unknown>>;
type Stored = Readonly<{ uid: string; key: string; text: string; kind: string; stages?: readonly string[]; stageIds?: readonly string[]; branch?: string | null }>;

const delivery: RecordDelivery = {
  list: { method: 'GET', path: '/vars' },
  items: 'vars',
  complete: { next: 'page.next', zero: ['hiddenCount'] },
  id: 'uid',
  name: 'key',
  value: 'text',
  environment: {
    option: 'stage',
    fixed: { names: ['live', 'test'], field: 'stages' },
    lookup: { read: { method: 'GET', path: '/stages/{environment}' }, option: 'stageId', id: 'stage.id', field: 'stageIds' },
  },
  narrow: [{ field: 'branch', option: 'branch', environment: 'test' }],
  read: { method: 'GET', path: '/vars/{record.id}' },
  readable: [{ field: 'kind', is: 'plain' }, { field: 'shown', is: true }],
  hidden: { field: 'kind', is: 'secret' },
  create: { method: 'POST', path: '/vars', json: { key: '{name}', text: '{value}', kind: 'normal' } },
  failed: 'failed',
  edit: { method: 'PATCH', path: '/vars/{record.id}', json: { text: '{value}' } },
};

const at = (x: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v as Row | undefined)?.[k], x);
/** One pass, so a value that looks like a {name} is sent as it is. Empty options are left out. */
const fillIn = (x: unknown, names: Row): unknown => {
  if (typeof x === 'string') {
    const whole = /^\{([\w.]+)\}$/.exec(x)?.[1];
    return whole ? at(names, whole) : x.replace(/\{([\w.]+)\}/g, (_, name) => String(at(names, name)));
  }
  if (Array.isArray(x)) return x.map((v) => fillIn(v, names));
  if (typeof x !== 'object' || x === null) return x;
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fillIn(v, names)] as const).filter(([, v]) => v !== undefined));
};

type Sent = Readonly<{ method: string; path: string; json?: Row }>;
/** `lost`: the provider does the work and its reply never arrives. `down`: nothing gets there. */
type Trouble = 'lost' | 'down' | 'refused' | 'listed';
type Options = Readonly<{ trouble?: (sent: Sent, count: number) => Trouble | undefined; list?: Row; replies?: (sent: Sent) => unknown }>;

/** The provider's own database changes, so the Map and the log here do too. Tests only see copies. */
function madeUp(records: readonly Stored[], options: Row, { trouble, list = {}, replies }: Options = {}) {
  const store = new Map(records.map((r) => [r.uid, r]));
  const log: Sent[] = [];
  const show = (r: Stored, one: boolean) => ({ ...r, text: one && r.kind !== 'secret' ? r.text : 'unreadable', shown: one && r.kind !== 'secret' });
  const answer = ({ method, path, json }: Sent): unknown => {
    const uid = path.split('/')[2];
    if (path.startsWith('/stages/')) return uid === 'qa' || uid === 'st_qa' ? { stage: { id: 'st_qa' } } : {};
    if (method === 'POST') {
      const made = { uid: `new_${log.length}`, ...json } as unknown as Stored;
      store.set(made.uid, made);
      return { created: true, failed: [] };
    }
    const found = uid === undefined ? undefined : store.get(uid);
    if (method === 'PATCH' && found) store.set(found.uid, { ...found, ...json } as Stored);
    return found ? show(found, true) : { vars: [...store.values()].map((r) => show(r, false)), ...list };
  };
  const send: OutSend = async (request: OutRequest, fill, json) => {
    const names = { option: Object.fromEntries(Object.entries(options).filter(([, v]) => v !== '')), ...fill };
    const body = fillIn(json ?? request.json, names) as Row | undefined;
    const sent: Sent = { method: request.method, path: String(fillIn(request.path, names)), ...(body && { json: body }) };
    log.push(sent);
    const wrong = trouble?.(sent, log.filter((s) => s.method === sent.method).length);
    if (wrong === 'refused') throw new OutFailure(ERROR_CODES.DEPLOY_PUSH_FAILED, 403);
    if (wrong === 'down') throw new OutFailure(ERROR_CODES.DEPLOY_PUSH_FAILED, undefined, true);
    if (wrong === 'listed') return { failed: [{ code: 'taken' }] };
    const reply = replies?.(sent) ?? answer(sent);
    if (wrong === 'lost') throw new OutFailure(ERROR_CODES.DEPLOY_PUSH_FAILED, undefined, true);
    return reply;
  };
  const target: RecordTarget = { delivery, options, send };
  return {
    target,
    writes: () => log.filter((s) => s.method !== 'GET'),
    records: () => [...store.values()],
    sees: (stage: string, key: string) => [...store.values()].filter((r) => r.key === key && [...(r.stages ?? []), ...(r.stageIds ?? [])].includes(stage)).map((r) => r.text),
  };
}

const live = { stage: 'live' };
const record = (uid: string, key: string, stages: readonly string[], more: Partial<Stored> = {}): Stored => ({ uid, key, text: 'old', kind: 'normal', stages, ...more });
const shared = record('s', 'A', ['live', 'test']);

async function deliver(p: ReturnType<typeof madeUp>, values: Readonly<Record<string, string>>) {
  const planned = await planRecords(p.target, Object.keys(values), values);
  if (!planned.ok) return { planned, result: undefined };
  return { planned, result: await applyRecords(p.target, planned.plan, values) };
}

describe('a delivery that goes well', () => {
  test('creates what is missing, edits what is its own, and leaves equal values and other variables alone', async () => {
    const p = madeUp([record('1', 'A', ['live']), record('2', 'SAME', ['live']), record('3', 'OTHER', ['live'])], live);
    const { result } = await deliver(p, { A: 'new', SAME: 'old', B: 'first' });
    expect(result).toEqual({ unchanged: ['SAME'], written: ['A', 'B'], notVerified: [], different: [], possiblyWritten: [], notTried: [] });
    expect(p.writes().map((w) => w.method)).toEqual(['PATCH', 'POST']);
    expect([p.sees('live', 'A'), p.sees('live', 'B'), p.sees('live', 'OTHER')]).toEqual([['new'], ['first'], ['old']]);
  });

  test('gives this environment its own record and never changes what another sees', async () => {
    const p = madeUp([shared], live);
    const { result } = await deliver(p, { A: 'new' });
    expect(result?.written).toEqual(['A']);
    expect([p.sees('live', 'A'), p.sees('test', 'A')]).toEqual([['new'], ['old']]);
  });

  test('leaves a shared record alone when its value is the same', async () => {
    const p = madeUp([shared], live);
    expect((await deliver(p, { A: 'old' })).result?.unchanged).toEqual(['A']);
    expect(p.writes()).toEqual([]);
  });

  test('sends an empty value, and one that looks like a {name}', async () => {
    const p = madeUp([record('1', 'EMPTY', ['live'])], live);
    expect((await deliver(p, { EMPTY: '', BRACES: '{name}' })).result?.written).toEqual(['EMPTY', 'BRACES']);
    expect([p.sees('live', 'EMPTY'), p.sees('live', 'BRACES')]).toEqual([[''], ['{name}']]);
  });

  test('finds an environment the provider does not always have, by its ID or its name', async () => {
    const results = await Promise.all([{ stage: 'qa' }, { stage: 'renamed', stageId: 'st_qa' }].map(async (options) => {
      const p = madeUp([record('1', 'A', ['live'], { stageIds: ['st_qa'] })], options);
      const { result } = await deliver(p, { A: 'new' });
      return [result?.written, p.sees('st_qa', 'A'), p.sees('live', 'A')];
    }));
    expect(results).toEqual([[['A'], ['new'], ['old']], [['A'], ['new'], ['old']]]);
  });
});

describe('a field that narrows one environment', () => {
  test('tells records apart there, and is cleared when that environment comes off', async () => {
    const p = madeUp([record('1', 'A', ['test']), record('2', 'A', ['test', 'live'], { branch: 'x{y}' })], { stage: 'test', branch: 'x{y}' });
    expect((await deliver(p, { A: 'new' })).result?.written).toEqual(['A']);
    expect(p.records().map(({ text, stages, branch }) => ({ text, stages, branch }))).toEqual([
      { text: 'old', stages: ['test'], branch: undefined },
      { text: 'old', stages: ['live'], branch: null },
      { text: 'new', stages: ['test'], branch: 'x{y}' },
    ]);
  });

  test('says nothing about any other environment', async () => {
    const p = madeUp([record('1', 'A', ['live', 'test'], { branch: 'x' })], live);
    const { planned } = await deliver(p, { A: 'new' });
    expect(planned.ok && planned.plan.changes[0].kind).toBe('split');
    expect(p.records()[0]).toMatchObject({ stages: ['test'], branch: 'x' });
  });
});

describe('a value the provider never shows', () => {
  test('is named in the plan, stays hidden when split, and is reported as not verified', async () => {
    const p = madeUp([{ ...shared, kind: 'secret' }], live);
    const { planned, result } = await deliver(p, { A: 'old' });
    expect(planned.ok && planned.plan.changes[0]).toMatchObject({ kind: 'split', hidden: true });
    expect(result).toMatchObject({ written: ['A'], notVerified: ['A'] });
    expect(p.records()[1].kind).toBe('secret');
  });
});

describe('nothing is written when', () => {
  const stopped = async (options: Row, list: Row) => {
    const p = madeUp([], options, { list });
    const { planned } = await deliver(p, { A: 'new' });
    expect(p.writes()).toEqual([]);
    return planned.ok ? undefined : planned.code;
  };
  test('the list has more than it returned', async () => {
    expect(await stopped(live, { page: { next: 5 } })).toBe(ERROR_CODES.DEPLOY_LIST_INCOMPLETE);
    expect(await stopped(live, { hiddenCount: 1 })).toBe(ERROR_CODES.DEPLOY_LIST_INCOMPLETE);
  });
  test('the reply has no list, or a record without its fields', async () => {
    expect(await stopped(live, { vars: undefined })).toBe(ERROR_CODES.DEPLOY_REPLY_UNEXPECTED);
    expect(await stopped(live, { vars: [{ key: 'A' }] })).toBe(ERROR_CODES.DEPLOY_REPLY_UNEXPECTED);
    expect(await stopped(live, { vars: [{ uid: '1', key: 'A', stages: [1] }] })).toBe(ERROR_CODES.DEPLOY_REPLY_UNEXPECTED);
  });
  test('the environment is not there', async () => {
    expect(await stopped({ stage: 'gone' }, {})).toBe(ERROR_CODES.DEPLOY_REPLY_UNEXPECTED);
    expect(await stopped({}, {})).toBe(ERROR_CODES.DEPLOY_ENVIRONMENT_UNKNOWN);
  });
  test('it is only a dry run, which cannot tell what is unchanged', async () => {
    const p = madeUp([shared, record('1', 'B', ['live'])], live);
    const planned = await planRecords(p.target, ['A', 'B', 'C']);
    expect(planned.ok && planned.plan.changes.map((c) => c.kind)).toEqual(['split', 'update', 'create']);
    expect(p.writes()).toEqual([]);
  });
});

test('null and 0 say the list is complete', async () => {
  const p = madeUp([], live, { list: { page: { next: null }, hiddenCount: 0 } });
  expect((await deliver(p, { A: 'new' })).result?.written).toEqual(['A']);
});

describe('a delivery that fails', () => {
  const on = (method: string, nth: number, wrong: Trouble, then?: (sent: Sent) => Trouble | undefined) => (sent: Sent, count: number) =>
    sent.method === method && count === nth ? wrong : then?.(sent);

  test('stops at the first refusal and says what is done and what is not', async () => {
    const p = madeUp([], live, { trouble: on('POST', 2, 'refused') });
    expect((await deliver(p, { A: '1', B: '2', C: '3' })).result).toEqual({
      unchanged: [],
      written: ['A'],
      notVerified: ['A'],
      different: [],
      failed: { name: 'B', code: ERROR_CODES.DEPLOY_PUSH_FAILED, status: 403 },
      possiblyWritten: [],
      notTried: ['C'],
    });
  });

  test('counts a failure listed inside a success as a failure', async () => {
    const p = madeUp([], live, { trouble: on('POST', 1, 'listed') });
    expect((await deliver(p, { A: 'new' })).result).toMatchObject({ written: [], failed: { name: 'A', code: ERROR_CODES.DEPLOY_WRITE_REFUSED } });
  });

  test('goes on when only the reply to an edit, a removal or a new record is lost', async () => {
    const seen = await Promise.all([
      madeUp([record('1', 'A', ['live'])], live, { trouble: on('PATCH', 1, 'lost') }),
      madeUp([shared], live, { trouble: on('PATCH', 1, 'lost') }),
      madeUp([shared], live, { trouble: on('POST', 1, 'lost') }),
    ].map(async (p) => {
      const { result } = await deliver(p, { A: 'new' });
      return [result?.written, result?.notVerified, p.sees('live', 'A'), p.sees('test', 'A')];
    }));
    expect(seen).toEqual([[['A'], [], ['new'], []], [['A'], [], ['new'], ['old']], [['A'], [], ['new'], ['old']]]);
  });

  test('says a hidden value may have been written when the reply is lost', async () => {
    const p = madeUp([record('1', 'A', ['live'], { kind: 'secret' })], live, { trouble: on('PATCH', 1, 'lost') });
    expect((await deliver(p, { A: 'new' })).result).toMatchObject({ written: [], failed: { name: 'A' }, possiblyWritten: ['A'] });
  });

  test('changes nothing when the removal never got there', async () => {
    const p = madeUp([shared], live, { trouble: on('PATCH', 1, 'down') });
    expect((await deliver(p, { A: 'new' })).result).toMatchObject({ failed: { code: ERROR_CODES.DEPLOY_PUSH_FAILED }, possiblyWritten: [] });
    expect(p.records()).toEqual([shared]);
  });

  test('puts the shared record back when no new one was made', async () => {
    const before = { ...shared, branch: '{x}' };
    const after = await Promise.all((['refused', 'listed', 'down'] as const).map(async (wrong) => {
      const p = madeUp([before], { stage: 'test', branch: '{x}' }, { trouble: on('POST', 1, wrong) });
      const { result } = await deliver(p, { A: 'new' });
      return [result?.failed?.name, result?.possiblyWritten, p.records()];
    }));
    expect(after).toEqual([['A', [], [before]], ['A', [], [before]], ['A', [], [before]]]);
  });

  test('says so when putting it back fails too, and the next deploy settles it', async () => {
    const noWayBack = (sent: Sent) => (sent.method === 'PATCH' && (sent.json?.stages as readonly string[]).length === 2 ? 'refused' as const : undefined);
    const p = madeUp([shared], live, { trouble: on('POST', 1, 'refused', noWayBack) });
    expect((await deliver(p, { A: 'new' })).result).toMatchObject({ failed: { name: 'A', code: ERROR_CODES.DEPLOY_SPLIT_NOT_RESTORED }, possiblyWritten: [] });
    expect((await deliver(madeUp(p.records(), live), { A: 'new' })).result?.written).toEqual(['A']);
  });

  test('does not risk a second record when it cannot see whether the first was made', async () => {
    const p = madeUp([shared], live, {
      trouble: (sent, count) => (sent.method === 'POST' ? 'lost' : sent.path === '/vars' && count > 2 ? 'down' : undefined),
    });
    expect((await deliver(p, { A: 'new' })).result).toMatchObject({ failed: { code: ERROR_CODES.DEPLOY_SPLIT_NOT_RESTORED }, possiblyWritten: ['A'] });
    expect(p.sees('live', 'A')).toEqual(['new']);
  });

  test('reports a value the provider changed', async () => {
    const p = madeUp([], live, { replies: (sent) => (sent.path.startsWith('/vars/') ? { kind: 'plain', text: 'something else' } : undefined) });
    expect((await deliver(p, { A: 'new' })).result).toMatchObject({ written: ['A'], different: ['A'] });
  });

  test('never repeats a value', async () => {
    const p = madeUp([shared], live, { trouble: (sent) => (sent.method === 'POST' ? 'refused' : undefined) });
    expect(JSON.stringify((await deliver(p, { A: 'do-not-print-me' })).result)).not.toContain('do-not-print-me');
  });
});
