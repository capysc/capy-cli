/** The save is the only place a flow meets a value someone else saved. The person picks which one Capy keeps. */
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { hashValue } from '../sync/compareSecrets';
import { isStaleBase, type Snapshot } from '../sync/commit';
import { isTargetConflict, type ConflictPayload } from '../sync/conflicts';
import type { FolderSync, GateOptions } from '../sync/gate';
import { ERROR_CODES } from '../types/index';
import type { FlowPlan } from './plan';

export enum Version { Flow = 'local', Capy = 'remote' }
/** Hashes only. `pinned` is what the variable held when the flow began. */
export type Difference = Readonly<{ name: string; pinned: string | null; local: string; remote: string }>;
/** Asks the person about every row. Stops the flow when they cancel. */
export type Choose = (rows: readonly Difference[]) => Promise<Readonly<Record<string, Version>>>;
type Value = Readonly<{ name: string; value: string }>;
type Answered = Readonly<Record<string, Readonly<{ remote: string; keep: Version }>>>;

const fail = (code: string): never => { throw new FlowRuntimeError(code); };

/** Returns the names it saved. For any other name the person kept the value Capy already had. */
export async function settle<T extends Value>({ action, values, began, read, write, choose }: Readonly<{
  action: FlowPlan['action']; values: readonly T[];
  /** Each variable's hash in Capy when the flow began. */
  began: Readonly<Record<string, string>>;
  read: () => Promise<Snapshot>;
  /** Saves on top of exactly `seen`, or throws the stale-base refusal having written nothing. */
  write: (values: readonly T[], seen: Snapshot) => Promise<void>;
  choose: Choose;
}>): Promise<readonly string[]> {
  const pinned = (name: string) => Object.hasOwn(began, name) ? began[name] : null;
  const attempt = async (before: Answered, retried: boolean): Promise<readonly string[]> => {
    const seen = await read();
    const rows = values.flatMap(({ name, value }): readonly Difference[] => {
      const remote = Object.hasOwn(seen.entries, name) ? seen.entries[name].hash : null;
      // Someone deleted it. There is no other version to pick, and saving would bring it back unasked.
      if (remote === null) return action === 'edit' && pinned(name) !== null ? fail('VARIABLE_MISSING') : [];
      if (remote === '') return fail(ERROR_CODES.SNAPSHOT_NOT_FOUND);
      const local = hashValue(value);
      return remote === local || (action === 'edit' && remote === pinned(name)) ? [] : [{ name, pinned: pinned(name), local, remote }];
    });
    // An answer holds only for the version the person saw.
    const settled = rows.filter(({ name, remote }) => Object.hasOwn(before, name) && before[name].remote === remote);
    const open = rows.filter(row => !settled.includes(row));
    const picked = open.length ? await choose(open) : {};
    const answers: Answered = Object.fromEntries([
      ...settled.map(({ name }) => [name, before[name]] as const),
      ...open.map(({ name, remote }) => [name, { remote, keep: picked[name] }] as const),
    ]);
    const ours = values.filter(({ name }) => !Object.hasOwn(answers, name) || answers[name].keep === Version.Flow);
    try {
      if (ours.length) await write(ours, seen);
    } catch (error) {
      if (retried || !isStaleBase(error)) throw error;
      return attempt(answers, true);
    }
    return ours.map(({ name }) => name);
  };
  return attempt({}, false);
}

/** True when every row is a variable of this flow with a value on both sides, so the save can settle it. */
export const savable = (conflict: ConflictPayload | undefined, names: readonly string[]): conflict is ConflictPayload =>
  conflict !== undefined && conflict.conflicts.length > 0 &&
  conflict.conflicts.every(row => !isTargetConflict(row) && names.includes(row.name) && row.local !== null && row.remote !== null);

/** Syncs the folder before the save. The folder's copy of a variable the flow replaces gives way. Any other conflict stops it. */
export async function syncAround(names: readonly string[], sync: (more?: GateOptions) => Promise<FolderSync>): Promise<void> {
  const first = await sync();
  if (first.ok) return;
  if (!savable(first.conflict, names)) return fail(first.code);
  const { conflicts, conflict_id: conflict } = first.conflict;
  const again = await sync({ conflictFlags: { resolve: conflicts.map(({ name }) => name + '=remote'), conflict } });
  return again.ok ? undefined : fail(again.code);
}
