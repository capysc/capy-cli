/** Finds one place and reads its values, the way a connector's `imports` describes. It only reads. Knows no provider. */
import { parse as parseDotenv } from 'dotenv';
import type { FindStep, OutFind, OutImports, OutPlace, TextDelivery } from '../flow/connector';
import { ERROR_CODES } from '../types/index';
import { hidesVariables, outsideText, RESERVED_RUNTIME_NAMES, splitManagedBlock } from './envBlock';
import { START, takeStep, type Trail } from './outFind';
import { namesOf } from './outPick';
import { readRecords, type FoundValue, type LeftOut } from './outRecords';
import { fieldAt, filled, optionsFill, OutFailure, OutIssue, present, reservedIn, type OutSend } from './outSend';

export type ImportPlace = OutPlace & Readonly<{ find: OutFind; imports: OutImports }>;
export const canImport = (place: OutPlace): place is ImportPlace => place.find !== undefined && place.imports !== undefined;

/** The {names} before the first dot: the steps a request or a template needs. */
const stepsIn = (value: unknown): readonly string[] => Array.from(JSON.stringify(value).matchAll(/\{([A-Za-z]\w*)\./g), m => m[1]);
const needs = ({ from }: FindStep): readonly string[] => from.flatMap(source => 'in' in source ? [source.in.split('.')[0]] : 'read' in source ? stepsIn(source.read) : []);

/** The step that names the environment, for a provider that keeps its variables by environment. */
export const environmentStep = ({ records, find }: ImportPlace): string | undefined =>
  records && stepsIn(find.options[records.environment.option] ?? '')[0];
/** The step a person has to name or choose: the innermost one a flag names. */
export const placeStep = ({ find, imports }: ImportPlace): FindStep => {
  const flagged = Object.values(imports.flags);
  return find.steps.filter(({ as }) => flagged.includes(as)).at(-1)!;
};
/** The option of a saved target that holds the id of that step. */
export const idOption = (place: ImportPlace): string | undefined => {
  const { as, id } = placeStep(place);
  return Object.keys(place.find.options).find(name => place.find.options[name] === `{${as}.${id}}`);
};

/** A step nobody could settle. `rows`: what there is to choose from. */
export class StepOpen extends Error {
  constructor(readonly step: FindStep, readonly trail: Trail, readonly rows: readonly Trail[]) {
    super(step.as);
    this.name = 'StepOpen';
  }
}

export type Wish = Readonly<{
  /** What the person named, by step. */
  named: Readonly<Record<string, string>>;
  /** Taken for the environment when the person didn't name one. */
  usualEnvironment: string;
  /** Asks the person. Without it an open step stops the import. */
  choose?: (find: OutFind, step: FindStep, trail: Trail, rows: readonly Trail[]) => Promise<Trail>;
}>;

/** The steps this import can't do without. A step that a person named by id needs none of the lists before it. */
function neededSteps({ find }: ImportPlace, named: Wish['named']): readonly FindStep[] {
  const wanted = find.steps.reduceRight<readonly string[]>((names, step) =>
    !names.includes(step.as) ? names : [...names, ...(named[step.as] !== undefined && step.one ? stepsIn(step.one) : needs(step))],
  [...stepsIn(find.options), ...Object.keys(named)]);
  return find.steps.filter(({ as }) => wanted.includes(as));
}

/** The row to go on with when the key may not read the one a person named. Null when nothing the connector describes gives one. */
const rowWithoutReading = async ({ id, refused = [] }: FindStep, fill: Readonly<Record<string, unknown>>, named: Wish['named'], send: OutSend): Promise<unknown> =>
  refused.reduce<Promise<unknown>>(async (before, { read, row }) => {
    const found = await before;
    if (found !== null || !Array.from(JSON.stringify(read).matchAll(/\{named\.(\w+)\}/g), m => m[1]).every(name => named[name] !== undefined)) return found;
    const reply = await send(read, { ...fill, named }).catch((error: unknown) => {
      // 400: what the person typed isn't in the form this read takes, so it can still fit the next one.
      if (error instanceof OutFailure && (error.code === OutIssue.NotFound || error.status === 400 || error.status === 403)) return undefined;
      throw error;
    });
    const made = reply === undefined ? null : filled(row, { ...fill, reply });
    return present(fieldAt(made, id!)) ? made : null;
  }, Promise.resolve(null));

/** The one row a person named, straight from the provider. Null when it has none by that name. */
async function readOne(step: FindStep, trail: Trail, given: string, named: Wish['named'], send: OutSend): Promise<Trail | null> {
  if (!step.one) return null;
  const fill = { ...trail.rows, given };
  const reply = await send(step.one, fill).catch(async (error: unknown) => {
    if (error instanceof OutFailure && error.code === OutIssue.NotFound) return null;
    const row = error instanceof OutFailure && error.status === 403 ? await rowWithoutReading(step, fill, named, send) : null;
    if (row !== null) return row;
    throw error;
  });
  if (reply === null) return null;
  // The provider's own id is what gets saved, never the name a person typed.
  if (typeof reply !== 'object' || !present(fieldAt(reply, step.id!))) throw new OutFailure(OutIssue.BadReply);
  return { ...trail, rows: { ...trail.rows, [step.as]: reply as Trail['rows'][string] } };
}

async function settleStep(place: ImportPlace, step: FindStep, trail: Trail, { named, usualEnvironment, choose }: Wish, send: OutSend): Promise<Trail> {
  const { find } = place;
  const given = named[step.as];
  const one = given === undefined ? null : await readOne(step, trail, given, named, send);
  if (one) return one;
  if (!needs(step).every(name => Object.hasOwn(trail.rows, name))) throw new StepOpen(step, trail, []);
  const rows = await takeStep(step, [trail], send);
  const open = (among: readonly Trail[]): Promise<Trail> => {
    if (among.length > 0 && choose) return choose(find, step, trail, among);
    throw new StepOpen(step, trail, among);
  };
  const called = (name: string): readonly Trail[] => rows.filter(row => namesOf(find, step, row).includes(name));
  if (given !== undefined) {
    const hits = called(given);
    return hits.length === 1 ? hits[0] : open(hits);
  }
  if (step.as === environmentStep(place)) {
    const usual = called(usualEnvironment);
    return usual.length === 1 ? usual[0] : open(rows);
  }
  if (step === placeStep(place)) return open(rows);
  // A row without an id is only what the connector offers beside the provider's own list.
  const own = step.id === undefined ? rows : rows.filter(row => present(fieldAt(row.rows[step.as], step.id!)));
  if (own.length === 1) return own[0];
  return rows.length === 1 ? rows[0] : open(rows);
}

/** One place, as far as the import needs to know it. */
export const locate = (place: ImportPlace, wish: Wish, send: OutSend): Promise<Trail> =>
  neededSteps(place, wish.named).reduce<Promise<Trail>>(async (trail, step) => settleStep(place, step, await trail, wish, send), Promise.resolve(START));

/** What a person should know about a value in a text. */
export const TextNote = { Reference: 'REFERENCE_VALUE', Dollar: 'VALUE_HAS_DOLLAR', Quoted: 'VALUE_QUOTED' } as const;
export type TextNote = (typeof TextNote)[keyof typeof TextNote];
/** `notes` are about values that are imported, except a reference: the provider fills that in, so there is no value to bring. */
export type ValuesRead = Readonly<{ values: readonly FoundValue[]; left: readonly LeftOut[]; notes: readonly Readonly<{ name: string; note: TextNote }>[] }>;

const isQuoted = (value: string): boolean => value.length > 1 && ['"', "'"].includes(value[0]) && value.at(-1) === value[0];
const notesOn = (value: string, reserved: readonly string[]): readonly TextNote[] =>
  reserved.some(part => value.includes(part)) ? [TextNote.Reference]
    : [...(value.includes('$') ? [TextNote.Dollar] : []), ...(isQuoted(value) ? [TextNote.Quoted] : [])];

/** The variables in a text, without the ones Capy put there. */
async function readText(delivery: TextDelivery, options: Readonly<Record<string, string>>, send: OutSend, wanted?: readonly string[]): Promise<ValuesRead> {
  const reply = await send(delivery.read, optionsFill(options));
  const text = fieldAt(reply, delivery.field);
  if (text !== null && typeof text !== 'string') throw new OutFailure(OutIssue.BadReply);
  const split = splitManagedBlock(text);
  // Without knowing which lines are Capy's own, an import with --overwrite could clear the wrong ones.
  if ('code' in split || hidesVariables(text)) throw new OutFailure(ERROR_CODES.DEPLOY_LIST_INCOMPLETE);
  const reserved = reservedIn(delivery, reply);
  const all = Object.entries(parseDotenv(outsideText(split))).filter(([name]) => !RESERVED_RUNTIME_NAMES.includes(name) && (!wanted || wanted.includes(name)))
    .map(([name, value]) => ({ name, value, notes: notesOn(value, reserved) }));
  return {
    values: all.filter(({ notes }) => !notes.includes(TextNote.Reference)).map(({ name, value }) => ({ name, value })),
    left: [],
    notes: all.flatMap(({ name, notes }) => notes.map(note => ({ name, note }))),
  };
}

/** The values of a place, or a stop when the provider didn't show all of it. */
export async function readValues(place: ImportPlace, options: Readonly<Record<string, string>>, send: OutSend, wanted?: readonly string[]): Promise<ValuesRead> {
  if (place.text) return readText(place.text, options, send, wanted);
  const withOptions: OutSend = (request, fill, json) => send(request, { ...fill, ...optionsFill(options) }, json);
  return { ...await readRecords({ delivery: place.records!, options, send: withOptions }, wanted), notes: [] };
}

/** What keep.lock records with one variable, besides what it records for every import. */
export const recordedFields = ({ imports }: ImportPlace, { rows }: Trail, record: FoundValue['record']): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(imports.fields).map(([name, value]) => [name, filled(value, { ...rows, record })] as const)
    .filter(([, value]) => present(value)).map(([name, value]) => [name, String(value)]));
