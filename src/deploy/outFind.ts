/** Lists the places a key can see, the way a connector's `find` describes. Knows no provider. */
import type { FindColumn, FindSource, FindStep, OutFind } from '../flow/connector';
import { ERROR_CODES } from '../types/index';
import { fieldAt, filled, OutFailure, OutIssue, present, type OutSend } from './outSend';

type Row = Readonly<Record<string, unknown>>;
/** One row of each step so far. It holds whole replies, which can have values in them, so only what `shownOf` and `optionsOf` take from it is ever printed or saved. */
export type Trail = Readonly<{ rows: Readonly<Record<string, Row>>; onlyWhenAlone: boolean }>;
export const START: Trail = { rows: {}, onlyWhenAlone: false };

const MOST_PAGES = 100;

const rowsIn = (list: unknown): readonly Row[] => {
  if (!Array.isArray(list) || !list.every(row => row !== null && typeof row === 'object' && !Array.isArray(row))) throw new OutFailure(OutIssue.BadReply);
  return list;
};

type Asked = Extract<FindSource, { read: unknown }>;
/** Every page from `next` on. A list that never ends, or says the same page comes next, isn't one Capy can call complete. */
async function pages(source: Asked, trail: Trail, send: OutSend, next?: unknown, page = 1): Promise<readonly Row[]> {
  const { read, items, next: more } = source;
  const reply = await send(next === undefined ? read : { ...read, query: { ...read.query, [more!.query]: '{next}' } }, { ...trail.rows, next });
  const list = items === undefined ? (Array.isArray(reply) ? reply : [reply]) : fieldAt(reply, items);
  const after = more && fieldAt(reply, more.field);
  const rows = rowsIn(list);
  if (!present(after)) return rows;
  if (after === next || page === MOST_PAGES || (typeof after !== 'string' && typeof after !== 'number')) throw new OutFailure(ERROR_CODES.DEPLOY_LIST_INCOMPLETE);
  return [...rows, ...await pages(source, trail, send, after, page + 1)];
}

const rowsOf = async (source: FindSource, trail: Trail, send: OutSend): Promise<readonly Row[]> =>
  'rows' in source ? source.rows : 'in' in source ? rowsIn(fieldAt(trail.rows, source.in)) : pages(source, trail, send);

/** The rows one step adds to each trail, in order. One at a time, because providers limit how fast a key may ask. */
export async function takeStep({ as, id, from }: FindStep, trails: readonly Trail[], send: OutSend): Promise<readonly Trail[]> {
  const pairs = trails.flatMap(trail => from.map(source => ({ trail, source })));
  const all = await pairs.reduce<Promise<readonly Trail[]>>(async (before, { trail, source }) => {
    const found = await before;
    const onlyWhenAlone = trail.onlyWhenAlone || ('rows' in source && source.onlyWhenAlone === true);
    return [...found, ...(await rowsOf(source, trail, send)).map(row => ({ rows: { ...trail.rows, [as]: row }, onlyWhenAlone }))];
  }, Promise.resolve([]));
  if (id === undefined) return all;
  const ids = all.map(({ rows }) => fieldAt(rows[as], id));
  return all.filter((_, i) => !present(ids[i]) || ids.indexOf(ids[i]) === i);
}

/** Every place, one trail each. */
export const findAll = ({ steps }: OutFind, send: OutSend): Promise<readonly Trail[]> =>
  steps.reduce<Promise<readonly Trail[]>>(async (trails, step) => takeStep(step, await trails, send), Promise.resolve([START]));

const textOf = (value: unknown): string | undefined => (typeof value === 'string' || typeof value === 'number') && present(value) ? String(value) : undefined;

export type Shown = Readonly<Partial<Record<FindColumn, string>>>;
/** What can be said about a place after the steps so far. */
export function shownOf({ shows }: OutFind, { rows }: Trail): Shown {
  const pairs = Object.entries(shows).map(([column, choices]) =>
    [column, choices.filter(({ when }) => !when || fieldAt(rows, when.field) === when.is).map(({ value }) => textOf(filled(value, rows))).find(present)] as const);
  return Object.fromEntries(pairs.filter(([, value]) => value !== undefined));
}
/** The options a target gets for a place. */
export const optionsOf = ({ options }: OutFind, { rows }: Trail): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(options).map(([name, value]) => [name, textOf(filled(value, rows))] as const).filter((pair): pair is readonly [string, string] => pair[1] !== undefined));
