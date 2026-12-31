/** Lets a person pick a place from the provider's own lists, or by its link. Knows no provider. */
import inquirer from 'inquirer';
import { FindColumn, type FindStep, type OutFind } from '../flow/connector';
import { fieldAt, OutFailure, type OutSend } from './outSend';
import { optionsOf, shownOf, START, takeStep, type Shown, type Trail } from './outFind';

/** The columns a person knows a place by, from the outside in. */
const NAMING = [FindColumn.Account, FindColumn.Project, FindColumn.Environment, FindColumn.Name] as const;
/** Names come from the provider, so nothing that could steer a terminal gets through. */
const plain = (name: string): string => name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '');
const nameOf = (shown: Shown): string => NAMING.map(column => shown[column]).filter(name => name !== undefined).map(plain).join(' / ');

/** The names this one step adds. */
const added = (find: OutFind, { as }: FindStep, trail: Trail): readonly string[] => {
  const before = shownOf(find, { ...trail, rows: Object.fromEntries(Object.entries(trail.rows).filter(([step]) => step !== as)) });
  const now = shownOf(find, trail);
  return NAMING.filter(column => now[column] !== undefined && now[column] !== before[column]).map(column => now[column]!);
};

/** What a person can call the row this step just added: its names, and its id. */
export const namesOf = (find: OutFind, step: FindStep, trail: Trail): readonly string[] =>
  [...added(find, step, trail), ...(step.id === undefined ? [] : [String(fieldAt(trail.rows[step.as], step.id) ?? '')])].filter(name => name !== '');

/** `failure`: why the next list couldn't be read. */
export type Way = Readonly<{ trail: Trail; left: readonly FindStep[]; failure?: OutFailure }>;
/** The rows of the next step, or why they can't be read. */
const rowsAfter = async (step: FindStep, trail: Trail, send: OutSend): Promise<readonly Trail[] | OutFailure> => {
  try {
    return await takeStep(step, [trail], send);
  } catch (error) {
    if (error instanceof OutFailure) return error;
    throw error;
  }
};
/** The part of a link that is a whole path part, and nothing less, so \`web\` never matches \`web-old\`. */
const partsOf = (link: string): readonly string[] =>
  (URL.canParse(link) ? new URL(link).pathname : link).split('/').filter(part => part !== '').map(part => { try { return decodeURIComponent(part); } catch { return part; } });

/** As far as a link leads without a doubt. A step it doesn't name ends it, or a project of the same name in another account could be taken. */
export const followLink = (find: OutFind, send: OutSend, link: string): Promise<Way> => follow(find, send, partsOf(link), { trail: START, left: find.steps });

async function follow(find: OutFind, send: OutSend, parts: readonly string[], way: Way): Promise<Way> {
  const [step, ...left] = way.left;
  if (!step) return way;
  const rows = await rowsAfter(step, way.trail, send);
  if (rows instanceof OutFailure) return way;
  if (rows.length === 1 && added(find, step, rows[0]).length === 0) return follow(find, send, parts, { trail: rows[0], left });
  const partFor = (trail: Trail): number => {
    const names = namesOf(find, step, trail);
    return parts.findIndex(part => names.includes(part));
  };
  const named = rows.filter(trail => partFor(trail) !== -1);
  // A part names one step only, or a project called like its account could be taken for one that isn't there.
  return named.length === 1 ? follow(find, send, parts.toSpliced(partFor(named[0]), 1), { trail: named[0], left }) : way;
}

export async function chooseRow(find: OutFind, step: FindStep, trail: Trail, rows: readonly Trail[]): Promise<Trail> {
  const within = nameOf(shownOf(find, trail));
  const { row } = await inquirer.prompt([{ type: 'list', name: 'row', message: within ? `Choose one in ${within}:` : 'Choose one:', pageSize: 15,
    choices: rows.map((value, i) => ({ name: added(find, step, value).map(plain).join(' / ') || '(no name)', value: i })) }]);
  return rows[row];
}

/** Asks for each step that is left. It stops early, with steps left, at a list that is empty or can't be read. */
export async function askTheRest(find: OutFind, send: OutSend, way: Way): Promise<Way> {
  const { trail, left: [step, ...left] } = way;
  if (!step) return way;
  const rows = await rowsAfter(step, trail, send);
  if (rows instanceof OutFailure) return { ...way, failure: rows };
  if (rows.length === 0) return way;
  if (rows.length === 1) return askTheRest(find, send, { trail: rows[0], left });
  return askTheRest(find, send, { trail: await chooseRow(find, step, trail, rows), left });
}

export type Picked = Readonly<{ options: Readonly<Record<string, string>>; branch?: string }>;
export const pickedOf = (find: OutFind, trail: Trail): Picked => {
  const { branch } = shownOf(find, trail);
  return { options: optionsOf(find, trail), ...(branch !== undefined && { branch }) };
};
/** Null when the person says it isn't the right one. */
export async function confirmed(find: OutFind, trail: Trail): Promise<Picked | null> {
  const { use } = await inquirer.prompt([{ type: 'confirm', name: 'use', message: `Deliver to ${nameOf(shownOf(find, trail)) || 'this place'}?`, default: true }]);
  return use ? pickedOf(find, trail) : null;
}
