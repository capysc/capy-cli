/** The save is the only place a flow meets a value someone else saved. The person picks which one Capy keeps. */
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { compareSecrets, hashValue } from '../sync/compareSecrets';
import { isStaleBase, type Snapshot } from '../sync/commit';
import { isTargetConflict, type ConflictPayload } from '../sync/conflicts';
import type { FolderSync, GateOptions } from '../sync/gate';
import { ERROR_CODES } from '../types/index';
import type { FlowPlan } from './plan';

export enum Version { Flow = 'local', Capy = 'remote' }
/** Hashes only. `pinned` is what the variable held when the flow began. */
export type Difference = Readonly<{ name: string; pinned: string | null; local: string; remote: string }>;
/** Asks the person about every row. Throws when they go back to the save, so nothing is written. */
export type Choose = (rows: readonly Difference[]) => Promise<Readonly<Record<string, Version>>>;
type Value = Readonly<{ name: string; value: string }>;
type Hashes = Readonly<Record<string, string>>;
/** What the save compares: Capy's latest, and the hashes of the flow's variables as the project folder holds them. */
export type Now = Readonly<{ seen: Snapshot; folder: Hashes }>;
type Answered = Readonly<Record<string, Readonly<{ remote: string; keep: Version }>>>;

const fail = (code: string): never => { throw new FlowRuntimeError(code); };

const only = (hashes: Hashes, names: readonly string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(hashes).filter(([name]) => names.includes(name)));
/** The variables this side and Capy hold different values for. */
const differ = (baseline: Hashes, side: Hashes, capy: Hashes) => compareSecrets(baseline, side, capy).diffs.filter(({ local, remote }) => local !== remote);

/** Returns the names it saved. For any other name the person kept the value Capy already had. */
export async function settle<T extends Value>({ action, values, began, read, write, choose }: Readonly<{
  action: FlowPlan['action']; values: readonly T[];
  /** Each variable's hash in Capy when the flow began. */
  began: Hashes;
  read: () => Promise<Now>;
  /** Saves on top of exactly what was read, or throws having written nothing. */
  write: (values: readonly T[], now: Now) => Promise<void>;
  choose: Choose;
}>): Promise<readonly string[]> {
  const names = values.map(({ name }) => name);
  const ours = Object.fromEntries(values.map(({ name, value }) => [name, hashValue(value)]));
  const pinned = (name: string) => Object.hasOwn(began, name) ? began[name] : null;
  const attempt = async (before: Answered, retried: boolean): Promise<readonly string[]> => {
    const now = await read();
    const capy = only(Object.fromEntries(Object.entries(now.seen.entries).map(([name, { hash }]) => [name, hash])), names);
    // Someone deleted it. There is no other version to pick, and saving would bring it back unasked.
    if (action === 'edit' && names.some(name => pinned(name) !== null && !Object.hasOwn(capy, name))) return fail('VARIABLE_MISSING');
    if (Object.values(capy).includes('')) return fail(ERROR_CODES.SNAPSHOT_NOT_FOUND);
    // An edit made in the folder is a third version, and the question has room for two. Saving would drop it unasked.
    if (differ(only(began, names), now.folder, capy).some(({ variable, pinned: was, local }) => local !== was && local !== ours[variable]))
      return fail(ERROR_CODES.SECRETS_CONFLICT);
    // Nothing an add replaces was agreed to, so it has no baseline.
    const rows = differ(action === 'edit' ? only(began, names) : {}, ours, capy).flatMap(({ variable, pinned: was, local, remote }): readonly Difference[] =>
      local && remote && remote !== was ? [{ name: variable, pinned: pinned(variable), local, remote }] : []);
    // An answer holds only for the version the person saw.
    const settled = rows.filter(({ name, remote }) => Object.hasOwn(before, name) && before[name].remote === remote);
    const open = rows.filter(row => !settled.includes(row));
    const picked = open.length ? await choose(open) : {};
    const answers: Answered = Object.fromEntries([
      ...settled.map(({ name }) => [name, before[name]] as const),
      ...open.map(({ name, remote }) => [name, { remote, keep: picked[name] }] as const),
    ]);
    const saving = values.filter(({ name }) => !Object.hasOwn(answers, name) || answers[name].keep === Version.Flow);
    try {
      if (saving.length) await write(saving, now);
    } catch (error) {
      if (retried || !isStaleBase(error)) throw error;
      return attempt(answers, true);
    }
    return saving.map(({ name }) => name);
  };
  return attempt({}, false);
}

/** True when every row is a variable of this flow that changed only in Capy, so the save can settle it and the folder has no edit to lose. */
export const savable = (conflict: ConflictPayload | undefined, names: readonly string[]): conflict is ConflictPayload =>
  conflict !== undefined && conflict.conflicts.length > 0 &&
  conflict.conflicts.every(row => !isTargetConflict(row) && names.includes(row.name) && row.local !== null && row.remote !== null && row.local === row.pinned);

/** Syncs the folder before the save. A teammate's newer value of a variable the flow replaces is taken first. Any other conflict stops it. */
export async function syncAround(names: readonly string[], sync: (more?: GateOptions) => Promise<FolderSync>): Promise<void> {
  const first = await sync();
  if (first.ok) return;
  if (!savable(first.conflict, names)) return fail(first.code);
  const { conflicts, conflict_id: conflict } = first.conflict;
  const again = await sync({ conflictFlags: { resolve: conflicts.map(({ name }) => name + '=remote'), conflict } });
  return again.ok ? undefined : fail(again.code);
}
