/**
 * Delivers to a provider that keeps one record for each variable, as a connector describes it.
 *
 * One record can serve several environments, and a delivery to one must never change what another sees. So Capy takes its
 * environment off a shared record and gives it a record of its own. It never deletes a record. Nothing here returns a value.
 */
import { ERROR_CODES, type ErrorCode } from '../types/index';
import type { ImportCase, RecordDelivery } from '../flow/connector';
import { OutFailure, type OutSend } from './outSend';

type Row = Readonly<Record<string, unknown>>;

export type RecordTarget = Readonly<{ delivery: RecordDelivery; options: Row; send: OutSend }>;

/** One environment, as the provider lists it: the record field, and what it holds there. */
type Place = Readonly<{ field: string; id: string }>;
type EnvRecord = Readonly<{ id: string; name: string; serves: readonly Place[]; hidden: boolean; raw: Row }>;

/** `hidden`: this replaces a value the provider never shows, so Capy can't tell whether it differs. */
export type RecordChange =
  | Readonly<{ kind: 'create'; name: string; hidden: false }>
  | Readonly<{ kind: 'update' | 'split' | 'unchanged'; name: string; hidden: boolean; record: EnvRecord }>;
export type RecordPlan = Readonly<{ place: Place; changes: readonly RecordChange[] }>;

export type Stopped = Readonly<{ code: ErrorCode; status?: number }>;

/** Names only. */
export type RecordResult = Readonly<{
  unchanged: readonly string[];
  /** The provider has these. */
  written: readonly string[];
  /** The part of `written` that Capy couldn't read back. */
  notVerified: readonly string[];
  /** The part of `written` where the provider now holds something else. */
  different: readonly string[];
  /** The one it stopped at. */
  failed?: Readonly<{ name: string }> & Stopped;
  /** That same one, when it may have been written all the same. */
  possiblyWritten: readonly string[];
  notTried: readonly string[];
}>;

const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const at = (x: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((value, key) => (isRow(value) && Object.hasOwn(value, key) ? value[key] : undefined), x);
const put = (into: Row, path: string, value: unknown): Row => {
  const [key, ...rest] = path.split('.');
  const inner = into[key];
  return { ...into, [key]: rest.length > 0 ? put(isRow(inner) ? inner : {}, rest.join('.'), value) : value };
};
const optionOf = (target: RecordTarget, name: string): string => {
  const value = target.options[name];
  return typeof value === 'string' ? value.trim() : '';
};

type Settled<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; failure: OutFailure }>;
async function settle<T>(work: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await work };
  } catch (error) {
    if (error instanceof OutFailure) return { ok: false, failure: error };
    throw error;
  }
}
const stoppedBy = ({ code, status }: OutFailure): Stopped => ({ code, ...(status === undefined ? {} : { status }) });
const unexpected = (): never => {
  throw new OutFailure(ERROR_CODES.DEPLOY_REPLY_UNEXPECTED);
};
/** One at a time, in order. */
const inOrder = <A, B>(items: readonly A[], run: (item: A) => Promise<B>): Promise<readonly B[]> =>
  items.reduce<Promise<readonly B[]>>(async (done, item) => [...(await done), await run(item)], Promise.resolve([]));

// ── Reading ────────────────────────────────────────────────────────────────

const placeFields = ({ environment }: RecordDelivery): readonly string[] => [
  environment.fixed.field,
  ...(environment.lookup ? [environment.lookup.field] : []),
];

function idsIn(raw: Row, field: string): readonly string[] {
  const value = at(raw, field) ?? [];
  const ids: readonly unknown[] = Array.isArray(value) ? value : [value];
  return ids.every((id): id is string => typeof id === 'string') ? ids : unexpected();
}

function readRecord(delivery: RecordDelivery, raw: unknown): EnvRecord {
  const [id, name] = [at(raw, delivery.id), at(raw, delivery.name)];
  if (!isRow(raw) || typeof id !== 'string' || id === '' || typeof name !== 'string') return unexpected();
  return {
    id,
    name,
    raw,
    serves: placeFields(delivery).flatMap((field) => idsIn(raw, field).map((place) => ({ field, id: place }))),
    hidden: isHidden(delivery, raw),
  };
}

const isHidden = ({ hidden }: RecordDelivery, raw: unknown): boolean => hidden !== undefined && at(raw, hidden.field) === hidden.is;

/** Every record, or a stop: acting on part of the list would create what is already there. */
async function readAll({ delivery, send }: RecordTarget): Promise<readonly EnvRecord[]> {
  const reply = await send(delivery.list, {});
  const items = at(reply, delivery.items);
  if (!Array.isArray(items)) return unexpected();
  const { next, zero } = delivery.complete;
  const more = next !== undefined && Boolean(at(reply, next));
  if (more || zero.some((field) => (at(reply, field) ?? 0) !== 0)) throw new OutFailure(ERROR_CODES.DEPLOY_LIST_INCOMPLETE);
  return items.map((raw) => readRecord(delivery, raw));
}

async function findPlace(target: RecordTarget): Promise<Place> {
  const { option, fixed, lookup } = target.delivery.environment;
  const name = optionOf(target, option);
  if (fixed.names.includes(name)) return { field: fixed.field, id: name };
  if (name === '' || !lookup) throw new OutFailure(ERROR_CODES.DEPLOY_ENVIRONMENT_UNKNOWN);
  const known = lookup.option === undefined ? '' : optionOf(target, lookup.option);
  const id = at(await target.send(lookup.read, { environment: known || name }), lookup.id);
  return typeof id === 'string' && id !== '' ? { field: lookup.field, id } : unexpected();
}

const isPlace = (a: Place) => (b: Place): boolean => a.field === b.field && a.id === b.id;

/** The fields that limit a record further in this environment. */
const narrowing = ({ environment, narrow }: RecordDelivery, place: Place) =>
  narrow.filter((n) => isPlace(place)({ field: environment.fixed.field, id: n.environment }));

const servingIn = (target: RecordTarget, records: readonly EnvRecord[], name: string, place: Place): readonly EnvRecord[] =>
  records.filter(
    (record) =>
      record.name === name &&
      record.serves.some(isPlace(place)) &&
      narrowing(target.delivery, place).every((n) => (at(record.raw, n.field) ?? '') === optionOf(target, n.option)),
  );

/** The record that serves this environment and no other. */
const ownIn = (target: RecordTarget, records: readonly EnvRecord[], name: string, place: Place): EnvRecord | undefined =>
  servingIn(target, records, name, place).find((record) => record.serves.length === 1);

/** Whether the provider holds `value`. `undefined` when it won't show what it holds. */
async function holds({ delivery, send }: RecordTarget, record: EnvRecord, value: string): Promise<boolean | undefined> {
  if (record.hidden) return undefined;
  const reply = await send(delivery.read, { record: { id: record.id } });
  const held = at(reply, delivery.value);
  const shown = !isHidden(delivery, reply) && delivery.readable.some(({ field, is }) => at(reply, field) === is);
  return shown && typeof held === 'string' ? held === value : undefined;
}

// ── Importing ──────────────────────────────────────────────────────────────

/** Reasons that hold for every provider. keep.lock keeps the first two, so they never change. */
export const LeftCode = { NotDecrypted: 'value_not_decrypted', NotFound: 'value_not_found', Empty: 'empty_value', Duplicate: 'duplicate_key' } as const;
/** `unreadable`: the provider has a value there and won't show it. `limit`: what narrows the record further than the place. */
export type LeftOut = Readonly<{ name: string; code: string; unreadable: boolean; limit?: Readonly<Record<string, string>> }>;
export type FoundValue = Readonly<{ name: string; value: string; record?: Row }>;

const applies = (raw: Row) => ({ field, is, not }: ImportCase): boolean => (not ? !not.some((value) => value === at(raw, field)) : at(raw, field) === is);

/** The values one environment gets, and why the rest is left out. Names in `wanted` only, when there are some. */
export async function readRecords(target: RecordTarget, wanted?: readonly string[]): Promise<Readonly<{ values: readonly FoundValue[]; left: readonly LeftOut[] }>> {
  const { delivery, send } = target;
  const place = await findPlace(target);
  const here = (await readAll(target)).filter(({ name, serves }) => serves.some(isPlace(place)) && (!wanted || wanted.includes(name)));
  const whyNot = ({ name, raw }: EnvRecord): LeftOut | null => {
    const skip = delivery.skip?.find(applies(raw));
    if (skip) return { name, code: skip.code, unreadable: false };
    const limit = narrowing(delivery, place).find((n) => (at(raw, n.field) ?? '') !== optionOf(target, n.option));
    if (limit) return { name, code: limit.code!, unreadable: false, limit: { [limit.option]: String(at(raw, limit.field) ?? '') } };
    const hidden = delivery.unreadable?.find(applies(raw));
    return hidden ? { name, code: hidden.code, unreadable: true } : null;
  };
  const sorted = here.map((record) => ({ record, left: whyNot(record) }));
  const open = sorted.flatMap(({ record, left }) => (left ? [] : [record]));
  const first = open.filter(({ name }, i) => open.findIndex((other) => other.name === name) === i);
  const shows = (reply: unknown): boolean => delivery.readable.some(({ field, is }) => at(reply, field) === is);
  const read = await inOrder(first, async ({ id, name, raw }): Promise<FoundValue | LeftOut> => {
    const reply = await settle(shows(raw) ? Promise.resolve<unknown>(raw) : send(delivery.read, { record: { id } }));
    if (!reply.ok && reply.failure.status === 404) return { name, code: LeftCode.NotFound, unreadable: true };
    if (!reply.ok) throw reply.failure;
    const value = at(reply.value, delivery.value) ?? '';
    if (typeof value !== 'string') return unexpected();
    // Checked first: a value the provider won't show can arrive as an empty one.
    if (!shows(reply.value)) return { name, code: LeftCode.NotDecrypted, unreadable: true };
    return value === '' ? { name, code: LeftCode.Empty, unreadable: false } : { name, value, record: raw };
  });
  return {
    values: read.flatMap((found) => ('value' in found ? [found] : [])),
    left: [
      ...sorted.flatMap(({ left }) => (left ? [left] : [])),
      ...open.filter((record) => !first.includes(record)).map(({ name }) => ({ name, code: LeftCode.Duplicate, unreadable: false })),
      ...read.flatMap((found) => ('code' in found ? [found] : [])),
    ],
  };
}

// ── Planning ───────────────────────────────────────────────────────────────

/** Works out every change before the first write. Without `values`, as in a dry run, it can't tell what is unchanged. */
export async function planRecords(
  target: RecordTarget,
  names: readonly string[],
  values?: Readonly<Record<string, string>>,
): Promise<Readonly<{ ok: true; plan: RecordPlan }> | (Readonly<{ ok: false }> & Stopped)> {
  const work = async (): Promise<RecordPlan> => {
    const place = await findPlace(target);
    const records = await readAll(target);
    const changes = await inOrder(names, async (name): Promise<RecordChange> => {
      const own = ownIn(target, records, name, place);
      const record = own ?? servingIn(target, records, name, place)[0];
      if (!record) return { kind: 'create', name, hidden: false };
      const same = values !== undefined && (await holds(target, record, values[name])) === true;
      return { kind: same ? 'unchanged' : own ? 'update' : 'split', name, hidden: record.hidden, record };
    });
    return { place, changes };
  };
  const planned = await settle(work());
  return planned.ok ? { ok: true, plan: planned.value } : { ok: false, ...stoppedBy(planned.failure) };
}

// ── Writing ────────────────────────────────────────────────────────────────

type Outcome = Readonly<{ ok: true }> | Readonly<{ ok: false; failure: OutFailure; possibly: boolean }>;
const done: Outcome = { ok: true };
const failedBy = (failure: OutFailure, possibly = false): Outcome => ({ ok: false, failure, possibly });
const notRestored = (possibly: boolean): Outcome => failedBy(new OutFailure(ERROR_CODES.DEPLOY_SPLIT_NOT_RESTORED), possibly);

async function create(target: RecordTarget, place: Place, change: RecordChange, value: string): Promise<void> {
  const { create: request, failed, hidden } = target.delivery;
  // The options and the environment go in as {names}, so a brace in a branch name is never read as one.
  const json = [
    ...(change.hidden && hidden ? [[hidden.field, hidden.is] as const] : []),
    [place.field, ['{environment}']] as const,
    ...narrowing(target.delivery, place).map((n) => [n.field, `{option.${n.option}}`] as const),
  ].reduce<Row>((body, [field, x]) => put(body, field, x), request.json ?? {});
  const reply = await target.send({ ...request, json }, { name: change.name, value, environment: place.id });
  const refused = failed === undefined ? undefined : at(reply, failed);
  if (Array.isArray(refused) ? refused.length > 0 : Boolean(refused)) throw new OutFailure(ERROR_CODES.DEPLOY_WRITE_REFUSED);
}

/** After a write with no clear answer: whether the provider holds the value now, as far as Capy can see. */
async function landed(target: RecordTarget, record: EnvRecord, value: string): Promise<boolean> {
  const held = await settle(holds(target, record, value));
  return held.ok && held.value === true;
}

async function update(target: RecordTarget, record: EnvRecord, value: string): Promise<Outcome> {
  const sent = await settle(target.send(target.delivery.edit, { record: { id: record.id }, value }));
  if (sent.ok) return done;
  if (!sent.failure.uncertain) return failedBy(sent.failure);
  return (await landed(target, record, value)) ? done : failedBy(sent.failure, true);
}

/** Gives this environment a record of its own. `undone` puts back what was taken off a shared one, when nothing was created. */
async function createOwn(
  target: RecordTarget,
  place: Place,
  change: RecordChange,
  value: string,
  undone?: () => Promise<boolean>,
): Promise<Outcome> {
  const giveUp = async (failure: OutFailure): Promise<Outcome> => (!undone || (await undone()) ? failedBy(failure) : notRestored(false));
  const made = await settle(create(target, place, change, value));
  if (made.ok) return done;
  if (!made.failure.uncertain) return giveUp(made.failure);
  const now = await settle(readAll(target));
  // Putting the shared record back could now leave two for this environment. Deploying again settles it either way.
  if (!now.ok) return undone ? notRestored(true) : failedBy(made.failure, true);
  const own = ownIn(target, now.value, change.name, place);
  if (!own) return giveUp(made.failure);
  return (await landed(target, own, value)) ? done : failedBy(made.failure, true);
}

type Fields = readonly (readonly [field: string, value: unknown])[];

/** The shared record without this environment. Everything else it serves stays as it was. */
function without(delivery: RecordDelivery, { raw }: EnvRecord, place: Place): Fields {
  const listed = placeFields(delivery)
    .filter((field) => field === delivery.environment.fixed.field || at(raw, field) != null)
    .map((field) => [field, idsIn(raw, field).filter((id) => !isPlace(place)({ field, id }))] as const);
  const cleared = narrowing(delivery, place)
    .filter((n) => Boolean(at(raw, n.field)))
    .map((n) => [n.field, null] as const);
  return [...listed, ...cleared];
}

/** The shared record's own fields, as they were listed. */
function asListed(delivery: RecordDelivery, { raw }: EnvRecord): Fields {
  const listed = placeFields(delivery)
    .filter((field) => field === delivery.environment.fixed.field || at(raw, field) != null)
    .map((field) => [field, idsIn(raw, field)] as const);
  const narrowed = delivery.narrow.filter((n) => Boolean(at(raw, n.field))).map((n) => [n.field, at(raw, n.field)] as const);
  return [...listed, ...narrowed];
}

/** The provider would refuse a second record for this environment, so it comes off the shared one first. */
async function split(target: RecordTarget, place: Place, change: RecordChange, shared: EnvRecord, value: string): Promise<Outcome> {
  // The provider's own text goes in as {names} too, so a brace in it is never read as one.
  const edit = (fields: Fields) =>
    settle(target.send(
      target.delivery.edit,
      { record: { id: shared.id }, kept: Object.fromEntries(fields.map(([, x], i) => [`n${i}`, x])) },
      fields.reduce<Row>((body, [field], i) => put(body, field, `{kept.n${i}}`), {}),
    ));
  const putBack = async (): Promise<boolean> => (await edit(asListed(target.delivery, shared))).ok;
  const taken = await edit(without(target.delivery, shared, place));
  if (taken.ok) return createOwn(target, place, change, value, putBack);
  if (!taken.failure.uncertain) return failedBy(taken.failure);
  const now = await settle(readAll(target));
  if (!now.ok) return (await putBack()) ? failedBy(taken.failure) : notRestored(false);
  const stillServes = now.value.some((record) => record.id === shared.id && record.serves.some(isPlace(place)));
  return stillServes ? failedBy(taken.failure) : createOwn(target, place, change, value, putBack);
}

function apply(target: RecordTarget, place: Place, change: RecordChange, value: string): Promise<Outcome> {
  if (change.kind === 'create') return createOwn(target, place, change, value);
  return change.kind === 'split' ? split(target, place, change, change.record, value) : update(target, change.record, value);
}

type Checked = 'verified' | 'not_verified' | 'different';

/** Reads everything back. A list that lacks a variable means the provider doesn't have it. */
async function verify(target: RecordTarget, place: Place, names: readonly string[], values: Readonly<Record<string, string>>): Promise<readonly Checked[]> {
  if (names.length === 0) return [];
  const now = await settle(readAll(target));
  if (!now.ok) return names.map(() => 'not_verified');
  return inOrder(names, async (name): Promise<Checked> => {
    const own = ownIn(target, now.value, name, place);
    if (!own) return 'different';
    const held = await settle(holds(target, own, values[name]));
    if (!held.ok || held.value === undefined) return 'not_verified';
    return held.value ? 'verified' : 'different';
  });
}

/** Writes the plan one variable at a time, and stops at the first that fails. `values` are the ones it was planned with. */
export async function applyRecords(target: RecordTarget, plan: RecordPlan, values: Readonly<Record<string, string>>): Promise<RecordResult> {
  const unchanged = plan.changes.filter((c) => c.kind === 'unchanged').map((c) => c.name);
  const writes = plan.changes.filter((c) => c.kind !== 'unchanged');
  const step = async (index: number): Promise<RecordResult> => {
    const written = writes.slice(0, index).map((c) => c.name);
    const change = writes[index];
    if (!change) {
      const checked = await verify(target, plan.place, written, values);
      const are = (state: Checked) => written.filter((_, i) => checked[i] === state);
      return { unchanged, written, notVerified: are('not_verified'), different: are('different'), possiblyWritten: [], notTried: [] };
    }
    const outcome = await apply(target, plan.place, change, values[change.name]);
    if (outcome.ok) return step(index + 1);
    return {
      unchanged,
      written,
      notVerified: written,
      different: [],
      failed: { name: change.name, ...stoppedBy(outcome.failure) },
      possiblyWritten: outcome.possibly ? [change.name] : [],
      notTried: writes.slice(index + 1).map((c) => c.name),
    };
  };
  return step(0);
}
