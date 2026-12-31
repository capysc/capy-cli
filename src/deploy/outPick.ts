/** Lets a person pick a place from the provider's own lists, or by its link. Knows no provider. */
import inquirer from 'inquirer';
import { FindColumn, type FindStep, type OutFind } from '../flow/connector';
import { fieldAt, optionsFill, OutFailure, type OutSend } from './outSend';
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

type Way = Readonly<{ trail: Trail; left: readonly FindStep[] }>;
/** The part of a link that is a whole path part, and nothing less, so \`web\` never matches \`web-old\`. */
const partsOf = (link: string): readonly string[] =>
  (URL.canParse(link) ? new URL(link).pathname : link).split('/').filter(part => part !== '').map(part => { try { return decodeURIComponent(part); } catch { return part; } });

/** As far as a link leads without a doubt. A step it doesn't name ends it, or a project of the same name in another account could be taken. */
export async function followLink(find: OutFind, send: OutSend, link: string, way: Way = { trail: START, left: find.steps }): Promise<Way> {
  const [step, ...left] = way.left;
  if (!step) return way;
  const parts = partsOf(link);
  const rows = await takeStep(step, [way.trail], send);
  if (rows.length === 1 && added(find, step, rows[0]).length === 0) return followLink(find, send, link, { trail: rows[0], left });
  const named = rows.filter(trail => [...added(find, step, trail), ...(step.id === undefined ? [] : [String(fieldAt(trail.rows[step.as], step.id) ?? '')])].some(name => parts.includes(name)));
  return named.length === 1 ? followLink(find, send, link, { trail: named[0], left }) : way;
}

/** Asks for each step that is left. Null when a list is empty. */
export async function askTheRest(find: OutFind, send: OutSend, { trail, left: [step, ...left] }: Way): Promise<Trail | null> {
  if (!step) return trail;
  const rows = await takeStep(step, [trail], send);
  if (rows.length === 0) return null;
  if (rows.length === 1) return askTheRest(find, send, { trail: rows[0], left });
  const { row } = await inquirer.prompt([{ type: 'list', name: 'row', message: nameOf(shownOf(find, trail)) ? `Choose one in ${nameOf(shownOf(find, trail))}:` : 'Choose one:', pageSize: 15,
    choices: rows.map((value, i) => ({ name: added(find, step, value).map(plain).join(' / ') || '(no name)', value: i })) }]);
  return askTheRest(find, send, { trail: rows[row], left });
}

export type Picked = Readonly<{ options: Readonly<Record<string, string>>; branch?: string }>;
/** Null when the person says it isn't the right one. */
export async function confirmed(find: OutFind, trail: Trail): Promise<Picked | null> {
  const shown = shownOf(find, trail);
  const { use } = await inquirer.prompt([{ type: 'confirm', name: 'use', message: `Deliver to ${nameOf(shown) || 'this place'}?`, default: true }]);
  return use ? { options: optionsOf(find, trail), ...(shown.branch !== undefined && { branch: shown.branch }) } : null;
}
