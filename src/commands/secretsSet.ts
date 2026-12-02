/**
 * `capy secrets` edit engine (CAP-698): set ONE secret NAME to a new value in
 * every chosen (project, branch) location, then open one keep.lock PR per repo.
 * Shared by the `capy secrets` TUI (`e`) and `capy secrets set NAME` (agents).
 *
 * The model: a `capy secrets` row is one NAME with one distinct value. The new
 * value is live in Capy as soon as it is pushed; the PR is only the pointer
 * (the keep.lock hash), so clones on the old keep.lock keep getting the old
 * value until they pull the merged PR.
 *
 * HOW A LOCATION IS PUSHED, with no project folder: the shared upload every
 * write uses (sync/commit.ts `uploadChanges`) — resolve the project key, read the
 * branch's blob + keep from the service, change only this variable, push with the
 * keep update and `base_keep_hash` through the same `pushSecrets` route,
 * `writeKeepCache`. Every OTHER variable's line in the blob is carried over byte
 * for byte (it is never decrypted and re-encrypted), so a push touches this one
 * variable and nothing else. Each branch is its own push.
 *
 * ONE PROJECT AT A TIME, AND READ BACK: all branches of a project are kept together on the service, so two pushes to
 * branches of the same project that overlap can overwrite each other while both answer success. The locations of one
 * project are therefore pushed one after another (different projects still run in parallel), and after each push
 * the location is read back from the service: it is `updated` only if what the service holds for that branch (the blob's
 * value and the keep's pin) is what was sent. A miss is pushed once more and read back again; a second miss is the
 * failed code `SECRET_NOT_PERSISTED`. A save the service refused as conflicting (`KEEP_WRITE_CONFLICT`) is pushed once
 * more too, then failed with that code.
 *
 * WHEN A LOCATION MOVED (docs/conflict-resolution.md, "Commands with no folder"):
 * `compareSecrets` over the fingerprint the row listed (pinned), the new value
 * (local) and what the location holds now (remote). Unchanged since the row was
 * listed: written. Moved: written only as the person answered (`local` writes,
 * `remote` leaves it), and an answer holds only for the state it was made against.
 *
 * HOW A REPO IS UPDATED: one PR on the repo's default branch through
 * keepLockPr's `openKeepLockPullRequest` (blob per keep.lock, one tree, one
 * commit). Only this variable's entries, taken from the server's keep after
 * the push, are folded into GitHub's CURRENT keep.lock at each project's path.
 * When GitHub's keep.lock disagrees with the server's about OTHER variables,
 * the PR still carries only this change and the result says
 * `keep_lock_diverged: true`.
 *
 * Locations and repos fail independently. A failure is a code, never a message,
 * and nothing here ever prints, returns or throws the value or any hash of it.
 */
import { SyncEngine } from '../sync/syncEngine';
import { UploadIo, envBlobOf, isStaleBase, keepWithChanges, snapshotFrom, uploadChanges, type Changes, type Snapshot } from '../sync/commit';
import type { SourceConflict } from '../sync/conflicts';
import { BoundAnswer, actionFor, holdsFor, movedRow, shownValueUnavailable } from '../sync/noFolder';
import { hashValue } from '../deploy/keepGate';
import type { EditSaveRecord } from '../deploy/keepGate';
import { writeKeepCache } from '../config/globalConfig';
import { CapyError, ERROR_CODES, KeepFile, KeepVariableEntry } from '../types/index';
import type { OrgRepoLink, ServiceClient } from '../service/serviceClient';
import { GithubApi, RepoRef, createGhApi, spawnGhRunnerAsync } from '../deploy/githubApi';
import { resolveGh } from '../utils/gh';
import { createRunKeyResolver } from '../crypto/keyResolver';
import { callWithBackoff, retryOnRateLimit } from '../service/capyCalls';
import { PACING_RESERVE, PoolItem, RateInfo, mergeRates, runPool } from '../utils/pool';
import type { Sleep } from '../utils/backoff';
import {
  KeepLockFileSpec,
  SkippedFile,
  newPrBranchName,
  openKeepLockPullRequest,
  readKeepLockBases,
  resolveDefaultBase,
} from './keepLockPr';
import { PROJECT_FILE_COPY } from '../core/projectFileCopy';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One (project, branch) a secret lives in. */
export interface SetLocation {
  readonly project_id: string;
  readonly project_name: string;
  readonly branch: string;
  readonly protected: boolean;
}

/** The part of a location a person or an agent reads. */
export interface LocationRef {
  readonly project: string;
  readonly branch: string;
  readonly protected: boolean;
}

/** One keep.lock folder (a project) inside a repo. `path` is `.` for the repo root. */
export interface RepoFile {
  readonly project_id: string;
  readonly project_name: string;
  readonly path: string;
}

/** A repo that will get one PR, and the keep.lock folders in it that change. */
export interface RepoTarget {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly files: readonly RepoFile[];
}

export interface SetRequest {
  readonly name: string;
  readonly value: string;
  readonly locations: readonly SetLocation[];
  readonly repos: readonly RepoTarget[];
  /** Each repo's PR base, by `repoKey`. Absent: the repo's default branch. */
  readonly bases?: Readonly<Record<string, string>>;
  /**
   * The fingerprint each location's row listed, by `locationKeyOf` (CAP-717): what the person was shown. A location
   * that holds something else now (and not the new value) moved since, and is written only as `answers` say.
   * Absent: the location is not compared.
   */
  readonly shown?: Readonly<Record<string, string>>;
  /** The answers for locations that moved, by `locationKeyOf`, each bound to the state it was made against. */
  readonly answers?: Readonly<Record<string, BoundAnswer>>;
  /** The value each location answered `pinned` gets written back: the plaintext of what the person was shown, by `locationKeyOf`. */
  readonly restore?: Readonly<Record<string, string>>;
  /** The run's key resolver, when the caller already unlocked (the unlock is once per run). Absent: opened here. */
  readonly keys?: KeyResolver;
}

export interface PrResult {
  readonly repo: string;
  readonly url: string;
  readonly base: string;
  readonly keep_lock_paths: readonly string[];
  readonly keep_lock_diverged: boolean;
  readonly locations: readonly LocationRef[];
  /** Folders left out because the base branch keeps the project's keep.lock in another stored folder. Present only when there are some. */
  readonly keep_lock_skipped?: readonly SkippedFile[];
}

export type FailedItem =
  | ({ readonly kind: 'location'; readonly code: string } & LocationRef)
  | { readonly kind: 'repo'; readonly repo: string; readonly code: string };

export interface SecretSetResult {
  readonly name: string;
  readonly updated: readonly LocationRef[];
  readonly unchanged: readonly LocationRef[];
  /** Locations whose variable was removed (the answer was `delete`). Left out of JSON when there are none. */
  readonly removed?: readonly LocationRef[];
  readonly prs: readonly PrResult[];
  /** Repos whose keep.lock on the default branch already carries these entries: no PR was needed. */
  readonly no_pr: ReadonlyArray<{ readonly repo: string; readonly reason: 'NO_DIFF_VS_BASE'; readonly keep_lock_skipped?: readonly SkippedFile[] }>;
  readonly failed: readonly FailedItem[];
  /**
   * Repos that were asked for but needed no PR because none of their locations
   * changed (every one already had this value). Left out when there are none.
   */
  readonly skipped?: ReadonlyArray<{ readonly repo: string; readonly reason: 'NOTHING_CHANGED' }>;
  /**
   * What a cancel left undone: locations never pushed and repos whose PR was never opened.
   * Empty (and left out of JSON) unless the run was stopped.
   */
  readonly cancelled?: readonly CancelledItem[];
}

export type CancelledItem = ({ readonly kind: 'location' } & LocationRef) | { readonly kind: 'repo'; readonly repo: string };

/** Where a running set is, for a live progress line. `done` counts FINISHED items; `inFlight` those running now. */
export interface RunProgress {
  readonly phase: 'pushing' | 'prs';
  readonly done: number;
  readonly inFlight: number;
  readonly total: number;
}

/**
 * Cooperative cancel, checked BETWEEN items so a push or a PR call is never cut
 * in half. `stopPushes`: start no further location pushes. `stopPrs`: start no
 * further PRs. Every item already running finishes. (A stop of the pushes still
 * lets the PRs for what WAS pushed go ahead.) `onStopping` fires once per phase when
 * a stop is noticed with items still running: how many will be waited for.
 */
export interface RunHooks {
  readonly onProgress?: (progress: RunProgress) => void;
  readonly onStopping?: (stopping: { readonly phase: RunProgress['phase']; readonly inFlight: number }) => void;
  readonly stopPushes?: AbortSignal;
  readonly stopPrs?: AbortSignal;
}

/** Location pushes running at once. */
export const LOCATION_CONCURRENCY = 6;
/** Repos getting their PR at once (the steps within one repo stay in order). */
export const PR_CONCURRENCY = 4;

/** A project key by project id, from the one unlock of a run. */
export type KeyResolver = (projectId: string) => Promise<string>;

/** Everything external, injected: tests pass fakes; `createSetEnv` builds the real one. */
export interface SetEnv {
  readonly client: Pick<ServiceClient, 'getDecryptData' | 'pushSecrets'>;
  readonly orgId: string;
  /**
   * Unlocks ONCE for one run and returns the project-key resolver for it (the org master
   * key is unwrapped once and kept in memory only for that run). Call it once per run, and
   * only when a key will be needed: the unwrap starts at once.
   */
  readonly openKeys: () => KeyResolver;
  readonly writeCache: (orgId: string, projectId: string, keepHash: string, envBlob: string) => void;
  /** `undefined` when `gh` is not installed. */
  readonly github: () => GithubApi | undefined;
  readonly branchName: () => string;
  /** Waits between retries of a rate-limited call, and the clock for pacing. Tests inject instant ones. */
  readonly sleep?: Sleep;
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

export const GITHUB_HOST = 'github.com';

export const locationRef = (l: SetLocation): LocationRef => ({
  project: l.project_name,
  branch: l.branch,
  protected: l.protected,
});

/** `owner/name`, as written by whoever reported the link. */
export const repoLabel = (t: { readonly owner: string; readonly name: string }): string => `${t.owner}/${t.name}`;

/** Case-insensitive identity of a repo: GitHub owners and names are. */
export const repoKey = (t: { readonly host: string; readonly owner: string; readonly name: string }): string =>
  `${t.host.toLowerCase()}/${t.owner.toLowerCase()}/${t.name.toLowerCase()}`;

/** The keep.lock path inside the repo for a project folder (`.` = root). */
export const keepLockPathOf = (folder: string): string => (folder === '.' ? 'keep.lock' : `${folder}/keep.lock`);

function codeOf(err: unknown): string {
  return err instanceof CapyError ? err.code : ERROR_CODES.SERVICE_ERROR;
}

const unique = <T>(items: readonly T[]): readonly T[] => [...new Set(items)];

// ---------------------------------------------------------------------------
// Repos: which repos a set of locations can get a PR in
// ---------------------------------------------------------------------------

export interface RepoPlanning {
  readonly targets: readonly RepoTarget[];
  /** Project names with no GitHub repo linked: no PR can be opened for them. */
  readonly notLinked: readonly string[];
}

/**
 * The repos (from `GET /orgs/:id/repos`) for the projects of `locations`.
 * Only GitHub repos can get a PR. A repo with several of these projects is one
 * target with one file per project folder.
 */
export function planRepos(
  locations: ReadonlyArray<{ readonly project_id: string; readonly project_name: string }>,
  links: readonly OrgRepoLink[],
): RepoPlanning {
  const projects = unique(locations.map((l) => l.project_id)).map((id) => ({
    id,
    name: locations.find((l) => l.project_id === id)?.project_name ?? id,
  }));
  const ids = new Set(projects.map((p) => p.id));
  const github = links.filter((l) => ids.has(l.project_id) && l.host.toLowerCase() === GITHUB_HOST);

  const keys = unique(github.map(repoKey));
  const targets = keys.map((key): RepoTarget => {
    const group = github.filter((l) => repoKey(l) === key);
    const files = group
      .filter((l, i) => group.findIndex((o) => o.project_id === l.project_id && o.path === l.path) === i)
      .map((l) => ({ project_id: l.project_id, project_name: l.project_name, path: l.path }));
    return { host: GITHUB_HOST, owner: group[0].owner, name: group[0].name, files };
  });

  const notLinked = projects.filter((p) => !github.some((l) => l.project_id === p.id)).map((p) => p.name);
  return { targets, notLinked: [...notLinked].sort() };
}

// ---------------------------------------------------------------------------
// Divergence
// ---------------------------------------------------------------------------

const hashOn = (keep: KeepFile, variable: string, branch: string): string | undefined =>
  keep.variables[variable]?.find((e) => e.branch === branch)?.value_hash;

/**
 * Whether GitHub's keep.lock disagrees with the server's about any variable OTHER
 * than `name`, on any of `branches` (present on one side only counts).
 */
export function keepDiverged(
  github: KeepFile,
  server: KeepFile,
  name: string,
  branches: readonly string[],
): boolean {
  const variables = unique([...Object.keys(github.variables), ...Object.keys(server.variables)]).filter((v) => v !== name);
  return variables.some((v) => branches.some((b) => hashOn(github, v, b) !== hashOn(server, v, b)));
}

// ---------------------------------------------------------------------------
// One location
// ---------------------------------------------------------------------------

type LocationOutcome =
  | { readonly kind: 'updated'; readonly location: SetLocation; readonly entry: KeepVariableEntry; readonly serverKeep: KeepFile }
  | { readonly kind: 'unchanged'; readonly location: SetLocation }
  | { readonly kind: 'removed'; readonly location: SetLocation }
  | { readonly kind: 'failed'; readonly location: SetLocation; readonly code: string };

function parseKeepJson(raw: string | undefined): KeepFile | undefined {
  if (raw === undefined || raw === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    const obj = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
    const vars = obj?.variables;
    return typeof vars === 'object' && vars !== null && !Array.isArray(vars) ? (parsed as KeepFile) : undefined;
  } catch {
    return undefined;
  }
}

type Tried<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

const settled = <T>(promise: Promise<T>): Promise<Tried<T>> =>
  promise.then(
    (value): Tried<T> => ({ ok: true, value }),
    (error: unknown): Tried<T> => ({ ok: false, error }),
  );

const withRate = <R>(result: R, rate: RateInfo | undefined): PoolItem<R> => ({ result, ...(rate === undefined ? {} : { rate }) });
const failedItem = (location: SetLocation, err: unknown, rate?: RateInfo): PoolItem<LocationOutcome> =>
  withRate<LocationOutcome>({ kind: 'failed', location, code: codeOf(err) }, rate);

/** A call that failed, with the rate-limit reading it saw: how the bulk transport reports it through the shared upload. */
class RatedFailure extends Error {
  constructor(
    readonly error: unknown,
    readonly rate: RateInfo | undefined,
  ) {
    super('rated failure');
  }
}

/** The error a failure carries (a transport failure wraps the real one), and its reading. */
const unwrapped = (err: unknown): { readonly error: unknown; readonly rate: RateInfo | undefined } =>
  err instanceof RatedFailure ? { error: err.error, rate: err.rate } : { error: err, rate: undefined };

/** The shared upload's transport for the bulk writes: every call reads the rate-limit headers and waits out a 429. */
function bulkIo(env: SetEnv, loc: SetLocation, projectKey: string): UploadIo {
  return {
    read: async () => {
      const read = await callWithBackoff((onRate) => env.client.getDecryptData(loc.project_id, loc.branch, undefined, true, onRate), env.sleep);
      if (!read.ok) throw new RatedFailure(read.error, read.rate);
      return { snapshot: snapshotFrom(read.value, loc.branch, projectKey), rate: read.rate };
    },
    push: async (keepFile, envBlob, baseKeepHash) => {
      const pushed = await callWithBackoff((onRate) => env.client.pushSecrets(loc.project_id, keepFile, envBlob, loc.branch, onRate, baseKeepHash), env.sleep);
      if (!pushed.ok) throw new RatedFailure(pushed.error, pushed.rate);
      return { result: pushed.value, rate: pushed.rate };
    },
  };
}

/**
 * One location: read the current branch, replace `name`, push (the shared upload, with `base_keep_hash`), write the
 * cache. Never throws; reports the rate-limit reading it saw. If the server says someone saved since the read
 * (`SECRETS_STALE_BASE`), the location is read and compared once more from the new latest. After the push the location is
 * read back; a read that does not show what was sent (or a `KEEP_WRITE_CONFLICT`) is pushed once more, then failed.
 */
async function pushLocation(
  env: SetEnv,
  keys: KeyResolver,
  loc: SetLocation,
  name: string,
  value: string,
  check: { readonly shown?: string; readonly answer?: BoundAnswer; readonly restore?: string },
  retried: Retried = FIRST_TRY,
): Promise<PoolItem<LocationOutcome>> {
  const key = await settled(keys(loc.project_id));
  if (!key.ok) return failedItem(loc, key.error);
  const io = bulkIo(env, loc, key.value);
  const read = await settled(io.read());
  if (!read.ok) {
    const failure = unwrapped(read.error);
    return failedItem(loc, failure.error, failure.rate);
  }
  const { snapshot, rate: readRate } = read.value;
  const entry = snapshot.entries[name];
  // Already holding the new value is `unchanged` for a write on its first try or after a refused push; never after a read-back miss (the pin may be what is missing), and never for a restore or a removal.
  const mayBeUnchanged = retried.plan === undefined || (retried.plan.action === 'write' && !retried.rewrite);
  if (mayBeUnchanged && entry?.plaintext === value) return withRate<LocationOutcome>({ kind: 'unchanged', location: loc }, readRate);
  if (snapshot.keep === undefined) return failedItem(loc, new CapyError(PROJECT_FILE_COPY.damaged, ERROR_CODES.NO_KEEP_FILE), readRate);
  if (entry !== undefined && entry.plaintext === undefined) return failedItem(loc, new CapyError('variable not readable', ERROR_CODES.PERMISSION_DENIED), readRate);

  // Someone else changed it since the person looked: not overwritten unless they answered, against exactly this state.
  const moved =
    check.shown === undefined
      ? undefined
      : movedRow({
          name,
          project: loc.project_name,
          branch: loc.branch,
          shown: check.shown,
          local: hashValue(value),
          remote: entry?.hash,
          serverKeepHash: SyncEngine.computeKeepHash(snapshot.keep, loc.branch),
        });
  const answered = decideAction(retried.plan, entry, check, value, moved);
  if (!answered.ok) return failedItem(loc, answered.error, readRate);
  const action = answered.value;
  if (action === 'leave') return withRate<LocationOutcome>({ kind: 'unchanged', location: loc }, readRate);
  // Nothing to remove where the variable is already gone. On a retry (an attempt already validated this removal) that is the removal
  // done, and a pin that is still there is not "gone": it is pushed away.
  const retrying = retried.plan !== undefined;
  const pinNow = pinOn(snapshot, name, loc.branch) !== undefined;
  if (action === 'remove' && entry === undefined && !(retrying && pinNow)) {
    return withRate<LocationOutcome>({ kind: retrying ? 'removed' : 'unchanged', location: loc }, readRate);
  }
  const pinStays = retrying && pinNow;
  // `pinned` writes back the value that was shown; no plaintext for it is a refusal, never a guess.
  if (action === 'restore' && check.restore === undefined) return failedItem(loc, shownValueUnavailable(name), readRate);

  // What the server must hold for this branch after the push: the value sent, or nothing (a removal).
  const sent = action === 'remove' ? undefined : action === 'restore' ? check.restore : value;
  // A retry plans against a read that cannot say what `name` holds (the line keeps its place), so the line and the pin are
  // written even if the read already holds the value.
  const planned: Snapshot =
    retrying && action !== 'remove' && entry !== undefined
      ? { ...snapshot, entries: { ...snapshot.entries, [name]: { ...entry, plaintext: undefined } } }
      : snapshot;
  const uploaded = await settled(
    uploadChanges({
      client: env.client,
      projectId: loc.project_id,
      branch: loc.branch,
      projectKey: key.value,
      startKeep: snapshot.keep,
      changes: changesFor(action, name, value, check.restore),
      seen: planned,
      io,
      // A removal whose blob line is already gone but whose pin is not: the keep to push drops the pin (the shared upload would not).
      ...(action === 'remove' && pinStays ? { transformKeep: (keep: KeepFile) => keepWithChanges(keep, loc.branch, {}, [name], (n) => n) } : {}),
    }),
  );
  if (!uploaded.ok) {
    const failure = unwrapped(uploaded.error);
    // Nothing was saved. Either way the retry does the action this attempt validated.
    const plan = retried.plan ?? { action, before: entry?.hash };
    if (!retried.stale && isStaleBase(failure.error)) return pushLocation(env, keys, loc, name, value, check, { ...retried, stale: true, plan });
    if (!retried.miss && isWriteConflict(failure.error)) return pushLocation(env, keys, loc, name, value, check, { ...retried, miss: true, plan });
    return failedItem(loc, failure.error, mergeRates(readRate, failure.rate, (env.now ?? Date.now)()));
  }
  const pushRate = mergeRates(readRate, uploaded.value.rates.push, (env.now ?? Date.now)());
  const pushedResult = uploaded.value.result;
  if (pushedResult === undefined) return failedItem(loc, new CapyError('nothing was pushed', ERROR_CODES.SERVICE_ERROR), pushRate);

  // Read it back: the push is only done when the server holds what was sent. Before the cache is written, so a miss never leaves
  // a cache that says otherwise.
  const back = await settled(io.read());
  if (!back.ok) {
    const failure = unwrapped(back.error);
    return failedItem(loc, failure.error, mergeRates(pushRate, failure.rate, (env.now ?? Date.now)()));
  }
  const rate = mergeRates(pushRate, back.value.rate, (env.now ?? Date.now)());
  if (!holds(back.value.snapshot, name, loc.branch, sent)) {
    return retried.miss
      ? failedItem(loc, new CapyError('the server does not hold the new value', ERROR_CODES.SECRET_NOT_PERSISTED), rate) // COPY-FLAG
      : pushLocation(env, keys, loc, name, value, check, { ...retried, miss: true, rewrite: true, plan: retried.plan ?? { action, before: entry?.hash } });
  }

  const done = attemptSync(() => {
    env.writeCache(env.orgId, loc.project_id, pushedResult.keep_hash, envBlobOf(uploaded.value.lines));
    const adopted = SyncEngine.adoptServerKeep(pushedResult.keep_file, uploaded.value.keep, loc.branch);
    return { adopted, entry: adopted.variables[name]?.find((e) => e.branch === loc.branch) };
  });
  if (!done.ok) return failedItem(loc, done.error, rate);
  if (action === 'remove') return withRate<LocationOutcome>({ kind: 'removed', location: loc }, rate);
  return withRate<LocationOutcome>(
    done.value.entry === undefined
      ? { kind: 'failed', location: loc, code: ERROR_CODES.SERVICE_ERROR }
      : { kind: 'updated', location: loc, entry: done.value.entry, serverKeep: done.value.adopted },
    rate,
  );
}

/** The one retry a location gets for a write that did not stick (a read-back miss or `KEEP_WRITE_CONFLICT`), and the one for a stale base. */
interface Retried {
  readonly stale: boolean;
  readonly miss: boolean;
  /** The retry after a read-back miss writes the value again even if the read now shows it (its pin may be what is missing). */
  readonly rewrite: boolean;
  /** Set on exactly that retry: what the first try decided and validated. The retry does the same and never decides again. */
  readonly plan?: Planned;
}

/** The action for this attempt: the first try decides it (validating the person's answer); every later one does the same. */
function decideAction(
  plan: Planned | undefined,
  entry: { readonly hash: string } | undefined,
  check: { readonly shown?: string; readonly answer?: BoundAnswer; readonly restore?: string },
  value: string,
  moved: SourceConflict | undefined,
): Tried<ReturnType<typeof actionFor>> {
  if (plan !== undefined) return sameAction(plan, entry, check, value);
  if (moved === undefined) return { ok: true, value: 'write' };
  return answerAt(check, moved);
}

/** What the first try validated: the action it took, and what the location held when it was read (a fingerprint; `undefined`: no such variable). */
interface Planned {
  readonly action: 'write' | 'restore' | 'remove';
  readonly before: string | undefined;
}

const FIRST_TRY: Retried = { stale: false, miss: false, rewrite: false };

/**
 * The retry's action: exactly the one the first try validated. The location may now hold the old state (the push was lost), what
 * the push sent (it landed, only the pin or the read did not), or, if the person's check was on, nothing else: any other state
 * is someone else's change since, which is a conflict as it would have been on the first try. Never a different action.
 */
function sameAction(plan: Planned, entry: { readonly hash: string } | undefined, check: { readonly shown?: string; readonly restore?: string }, value: string): Tried<Planned['action']> {
  const sent = plan.action === 'remove' ? undefined : plan.action === 'restore' ? check.restore : value;
  const ours = sent === undefined ? entry === undefined : entry?.hash === hashValue(sent);
  const untouched = entry?.hash === plan.before;
  return check.shown === undefined || ours || untouched
    ? { ok: true, value: plan.action }
    : { ok: false, error: new CapyError('changed since it was read', ERROR_CODES.SECRETS_CONFLICT) };
}

const isWriteConflict = (err: unknown): boolean => err instanceof CapyError && err.code === ERROR_CODES.KEEP_WRITE_CONFLICT;

/** The keep's pin (fingerprint) for `name` on `branch` in a read; `undefined` when there is none. */
const pinOn = (snapshot: Snapshot, name: string, branch: string): string | undefined =>
  snapshot.keep?.variables[name]?.find((e) => e.branch === branch)?.value_hash;

/**
 * Whether a read of a branch shows what was sent: `sent` is the blob's value AND the keep's pin for that branch is the
 * fingerprint of it; `undefined` (the variable was removed) is no blob line AND no pin.
 */
function holds(snapshot: Snapshot, name: string, branch: string, sent: string | undefined): boolean {
  const pin = pinOn(snapshot, name, branch);
  const entry = snapshot.entries[name];
  return sent === undefined ? entry === undefined && pin === undefined : entry?.plaintext === sent && pin === hashValue(sent);
}

/** `f()` as a result instead of a throw. */
function attemptSync<T>(f: () => T): Tried<T> {
  try {
    return { ok: true, value: f() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** What the answer for a moved location does there: it must be bound to exactly the state that was read, else the location is not written. */
function answerAt(check: { readonly answer?: BoundAnswer }, moved: SourceConflict): Tried<ReturnType<typeof actionFor>> {
  return holdsFor(check.answer, moved)
    ? { ok: true, value: actionFor(check.answer.choice) }
    : { ok: false, error: new CapyError('changed since it was read', ERROR_CODES.SECRETS_CONFLICT) };
}

/** The change one location gets: the new value (`write`), the value that was shown (`restore`), or the variable removed (`remove`). */
const changesFor = (action: ReturnType<typeof actionFor>, name: string, value: string, restore: string | undefined): Changes =>
  action === 'remove' ? { set: {}, remove: [name] } : { set: { [name]: action === 'restore' && restore !== undefined ? restore : value }, remove: [] };

/** The plaintext of the value `hash` names, read from the first of `candidates` that still holds it (a location of the same row); `undefined` if none does. */
export async function recoverShownValue(
  env: SetEnv,
  keys: KeyResolver,
  candidates: readonly SetLocation[],
  name: string,
  hash: string,
): Promise<string | undefined> {
  const at = async (i: number): Promise<string | undefined> => {
    const loc = candidates[i];
    if (loc === undefined) return undefined;
    const found = await settled(
      (async (): Promise<string | undefined> => {
        const key = await keys(loc.project_id);
        const read = await callWithBackoff((onRate) => env.client.getDecryptData(loc.project_id, loc.branch, undefined, true, onRate), env.sleep);
        if (!read.ok) return undefined;
        const entry = snapshotFrom(read.value, loc.branch, key).entries[name];
        return entry !== undefined && entry.hash === hash ? entry.plaintext : undefined;
      })(),
    );
    return found.ok && found.value !== undefined ? found.value : at(i + 1);
  };
  return at(0);
}

export interface LocationPreview {
  readonly action: 'update' | 'unchanged';
  readonly serverKeep: KeepFile | undefined;
  /** What the location holds now, as fingerprints (never the value); absent when it could not be read. `hash` is absent when the location no longer has the variable. */
  readonly current?: { readonly hash: string | undefined; readonly serverKeepHash: string; readonly changedAt?: string };
}

/** A location whose value moved since its row was listed (CAP-717): the row `compareSecrets` gives, and when Capy's value last changed. */
export interface LocationConflict {
  readonly location: SetLocation;
  readonly conflict: SourceConflict;
  readonly changedAt?: string;
}

/** The identity an answer for a location is kept under. */
export const locationKeyOf = (l: Pick<SetLocation, 'project_id' | 'branch'>): string => `${l.project_id}/${l.branch}`;

/**
 * The locations whose value moved since their row was listed, and what they hold now: `shown` is each row's
 * fingerprint by `locationKeyOf`, `previews` are the reads of `locations`, in order. A location that could not be
 * read has nothing known to compare. Fingerprints only.
 */
export function movedLocations(
  name: string,
  value: string,
  locations: readonly SetLocation[],
  shown: Readonly<Record<string, string>>,
  previews: readonly LocationPreview[],
): readonly LocationConflict[] {
  return locations.flatMap((location, i): LocationConflict[] => {
    const current = previews[i]?.current;
    const was = shown[locationKeyOf(location)];
    if (current === undefined || was === undefined) return [];
    const conflict = movedRow({
      name,
      project: location.project_name,
      branch: location.branch,
      shown: was,
      local: hashValue(value),
      remote: current.hash,
      serverKeepHash: current.serverKeepHash,
    });
    return conflict === undefined ? [] : [{ location, conflict, ...(current.changedAt === undefined ? {} : { changedAt: current.changedAt }) }];
  });
}

const UNKNOWN_PREVIEW: LocationPreview = { action: 'update', serverKeep: undefined };

/** One location's dry run. `keysFor` is asked only when a value is given (the only case that needs a key). */
async function previewItem(
  env: SetEnv,
  keysFor: () => KeyResolver,
  loc: SetLocation,
  name: string,
  value: string | undefined,
): Promise<PoolItem<LocationPreview>> {
  const key = value === undefined ? undefined : await settled(keysFor()(loc.project_id));
  if (key !== undefined && !key.ok) return withRate(UNKNOWN_PREVIEW, undefined);
  const read = await callWithBackoff((onRate) => env.client.getDecryptData(loc.project_id, loc.branch, undefined, true, onRate), env.sleep);
  if (!read.ok) return withRate(UNKNOWN_PREVIEW, read.rate);
  if (key === undefined || !key.ok) return withRate({ action: 'update', serverKeep: parseKeepJson(read.value.keep_file) }, read.rate);
  const snapshot = attemptSync(() => snapshotFrom(read.value, loc.branch, key.value));
  const serverKeep = snapshot.ok ? snapshot.value.keep : undefined;
  const entry = snapshot.ok ? snapshot.value.entries[name] : undefined;
  return withRate<LocationPreview>(
    serverKeep === undefined || (entry !== undefined && entry.plaintext === undefined)
      ? UNKNOWN_PREVIEW
      : {
          action: entry?.plaintext === value ? 'unchanged' : 'update',
          serverKeep,
          current: {
            hash: entry?.hash,
            serverKeepHash: SyncEngine.computeKeepHash(serverKeep, loc.branch),
            changedAt: serverKeep.variables[name]?.find((e) => e.branch === loc.branch)?.changed_at,
          },
        },
    read.rate,
  );
}

/** Dry run of one location: would pushing `value` change it? `serverKeep` is `undefined` when that cannot be known (no value, or the read failed). */
export async function previewLocation(
  env: SetEnv,
  loc: SetLocation,
  name: string,
  value: string | undefined,
): Promise<LocationPreview> {
  return (await previewItem(env, () => env.openKeys(), loc, name, value)).result;
}

/** Dry run of many locations: ONE unlock, `LOCATION_CONCURRENCY` at a time, in input order. */
export async function previewLocations(
  env: SetEnv,
  locations: readonly SetLocation[],
  name: string,
  value: string | undefined,
  /** The run's key resolver, when the caller already unlocked. */
  opened?: KeyResolver,
): Promise<readonly LocationPreview[]> {
  const keys = value === undefined || locations.length === 0 ? undefined : (opened ?? env.openKeys());
  const pooled = await runPool({
    items: locations,
    limit: LOCATION_CONCURRENCY,
    run: (loc) => previewItem(env, () => keys ?? env.openKeys(), loc, name, value),
    reserve: PACING_RESERVE,
    now: env.now,
    sleep: env.sleep,
  });
  return pooled.results;
}

// ---------------------------------------------------------------------------
// Repos: bases and the PRs
// ---------------------------------------------------------------------------

/** How many per-repo reads run at once when the batched one fails as a whole. */
export const FALLBACK_CONCURRENCY = 6;

const refOf = (t: RepoTarget): RepoRef => ({ owner: t.owner, name: t.name });

/**
 * Each repo's PR base (its default branch), by `repoKey`. A repo whose base cannot
 * be read is left out (an unknown base). ONE batched GraphQL call per 50 repos (see
 * `GithubApi.getDefaultBranches`); only if that call fails as a whole does it fall
 * back to one `getRepo` per repo, `FALLBACK_CONCURRENCY` at a time. It never
 * waits forever: every `gh` call has a timeout, and a TIMEOUT answer (GitHub is
 * stalled) or an aborted `signal` means no base is known and nothing more is tried.
 */
export async function resolveBases(
  github: GithubApi | undefined,
  targets: readonly RepoTarget[],
  signal?: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  const stopped = (): boolean => signal?.aborted === true;
  if (github === undefined || targets.length === 0 || stopped()) return {};
  const batch = await github.getDefaultBranches(targets.map(refOf), { signal });
  if (!batch.ok && (batch.kind === 'TIMEOUT' || stopped())) return {};
  const bases: readonly (string | null)[] = batch.ok
    ? batch.value
    : (
        await runPool({
          items: targets,
          limit: FALLBACK_CONCURRENCY,
          run: async (t): Promise<PoolItem<string | null>> => {
            if (stopped()) return { result: null };
            const one = await resolveDefaultBase(github, refOf(t));
            return { result: one.ok ? one.base : null };
          },
        })
      ).results;
  return Object.fromEntries(targets.flatMap((t, i) => (bases[i] === null || bases[i] === undefined ? [] : [[repoKey(t), bases[i] as string]])));
}

const refsFor = (outcomes: readonly Extract<LocationOutcome, { kind: 'updated' }>[]): readonly LocationRef[] =>
  outcomes.map((o) => locationRef(o.location));

type RepoOutcome =
  | { readonly kind: 'pr'; readonly pr: PrResult }
  | { readonly kind: 'no_pr'; readonly repo: string; readonly skipped: readonly SkippedFile[] }
  | { readonly kind: 'failed'; readonly repo: string; readonly code: string };

async function openRepoPr(
  env: SetEnv,
  target: RepoTarget,
  name: string,
  updated: readonly Extract<LocationOutcome, { kind: 'updated' }>[],
  base: string | undefined,
): Promise<RepoOutcome | undefined> {
  const label = repoLabel(target);
  const inRepo = (o: { readonly location: SetLocation }) => target.files.some((f) => f.project_id === o.location.project_id);
  const pushed = updated.filter(inRepo);
  if (pushed.length === 0) return undefined;

  const github = env.github();
  if (github === undefined) return { kind: 'failed', repo: label, code: ERROR_CODES.KEEP_PR_GH_UNAVAILABLE };

  const specs = target.files
    .map((file) => ({ file, mine: pushed.filter((o) => o.location.project_id === file.project_id) }))
    .filter(({ mine }) => mine.length > 0)
    .map(({ file, mine }): KeepLockFileSpec => ({
      path: keepLockPathOf(file.path),
      records: mine.map((o): EditSaveRecord => ({ branch: o.location.branch, entries: [{ variable: name, entry: o.entry }] })),
      localKeep: mine[0].serverKeep,
      // The project's other stored folders in this repo: the base decides, at the write, which of them it lives in.
      alternates: target.files.filter((f) => f.project_id === file.project_id && f.path !== file.path).map((f) => keepLockPathOf(f.path)),
    }));

  const repo: RepoRef = { owner: target.owner, name: target.name };
  const opened = await openKeepLockPullRequest(
    { command: 'secrets', repo, files: specs, base },
    { github, branchName: env.branchName },
  );
  if (!opened.ok) {
    return opened.reason === 'NO_DIFF_VS_BASE'
      ? { kind: 'no_pr', repo: label, skipped: opened.skipped ?? [] }
      : { kind: 'failed', repo: label, code: opened.code };
  }

  const diverged = specs.some((spec, i) => {
    const before = opened.bases[i];
    const file = target.files.find((f) => keepLockPathOf(f.path) === spec.path);
    const mine = pushed.filter((o) => o.location.project_id === file?.project_id);
    return before.existed && mine.some((o) => keepDiverged(before.keep, o.serverKeep, name, [o.location.branch]));
  });
  return {
    kind: 'pr',
    pr: {
      repo: label,
      url: opened.pr_url,
      base: opened.base,
      keep_lock_paths: opened.paths,
      keep_lock_diverged: diverged,
      locations: refsFor(pushed),
      ...(opened.skipped === undefined ? {} : { keep_lock_skipped: opened.skipped }),
    },
  };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

type Pushed = Extract<LocationOutcome, { kind: 'updated' }>;

/** Never called: stands in for the resolver of a run that pushes nothing. */
const NO_KEYS: KeyResolver = async () => {
  throw new CapyError('no keys were opened', ERROR_CODES.SERVICE_ERROR);
};

/**
 * Pushes `req.value` to every location, `LOCATION_CONCURRENCY` at a time after ONE
 * unlock (never two at once for the same project, and each read back after its push), then opens one PR per repo (`PR_CONCURRENCY` at a time) for the locations
 * that were actually pushed. One failure never blocks another, and nothing here waits
 * forever (every GitHub call has a timeout, every service call too; a rate limit is
 * waited out a bounded number of times). `hooks` reports progress and lets the caller
 * stop: a stop starts nothing further and lets every item already running finish;
 * what it left unstarted is in `cancelled`. Everything in the result is in input order.
 */
export async function runSecretSet(req: SetRequest, env: SetEnv, hooks: RunHooks = {}): Promise<SecretSetResult> {
  const keys = req.locations.length === 0 || hooks.stopPushes?.aborted === true ? NO_KEYS : (req.keys ?? env.openKeys());
  const pushed = await runPool({
    items: req.locations,
    limit: LOCATION_CONCURRENCY,
    // The branches of one project share one stored file: they are pushed one after another, projects in parallel.
    lane: (loc) => loc.project_id,
    run: (loc) =>
      pushLocation(env, keys, loc, req.name, req.value, {
        shown: req.shown?.[locationKeyOf(loc)],
        answer: req.answers?.[locationKeyOf(loc)],
        restore: req.restore?.[locationKeyOf(loc)],
      }),
    stop: hooks.stopPushes,
    reserve: PACING_RESERVE,
    now: env.now,
    sleep: env.sleep,
    onChange: (p) => hooks.onProgress?.({ phase: 'pushing', ...p }),
    onStopping: (inFlight) => hooks.onStopping?.({ phase: 'pushing', inFlight }),
  });
  const outcomes = pushed.results;
  const updated = outcomes.filter((o): o is Pushed => o.kind === 'updated');
  const failedLocations = outcomes.flatMap((o): FailedItem[] =>
    o.kind === 'failed' ? [{ kind: 'location', ...locationRef(o.location), code: o.code }] : [],
  );

  // Only repos with a pushed location get a PR. A caller that read the default branches passes them (even an empty
  // map: then each PR resolves its own base, bounded); one that did not gets ONE batched read, not one `gh` call each.
  const planned = req.repos.filter((t) => updated.some((o) => t.files.some((f) => f.project_id === o.location.project_id)));
  const bases = req.bases ?? (planned.length > 0 ? await resolveBases(env.github(), planned, hooks.stopPrs) : {});

  const opened = await runPool({
    items: planned,
    limit: PR_CONCURRENCY,
    run: async (target): Promise<PoolItem<RepoOutcome | undefined>> => ({
      result: await openRepoPr(env, target, req.name, updated, bases[repoKey(target)]),
    }),
    stop: hooks.stopPrs,
    onChange: (p) => hooks.onProgress?.({ phase: 'prs', ...p }),
    onStopping: (inFlight) => hooks.onStopping?.({ phase: 'prs', inFlight }),
  });
  const present = opened.results.flatMap((o) => (o === undefined ? [] : [o]));

  // A repo with no pushed location gets no PR. Name it as skipped only when every one of its
  // locations ended unchanged: a failed or cancelled location is already reported as such.
  const inTarget = (t: RepoTarget) => (o: LocationOutcome) => t.files.some((f) => f.project_id === o.location.project_id);
  const cancelledLocations = new Set(pushed.cancelled.map((l) => `${l.project_id}\u0000${l.branch}`));
  const skipped = req.repos
    .filter((t) => !planned.includes(t))
    .filter((t) => {
      const mine = outcomes.filter(inTarget(t));
      const anyCancelled = req.locations.some(
        (l) => t.files.some((f) => f.project_id === l.project_id) && cancelledLocations.has(`${l.project_id}\u0000${l.branch}`),
      );
      return mine.length > 0 && !anyCancelled && mine.every((o) => o.kind === 'unchanged');
    })
    .map((t) => ({ repo: repoLabel(t), reason: 'NOTHING_CHANGED' as const }));

  const cancelled: readonly CancelledItem[] = [
    ...pushed.cancelled.map((l): CancelledItem => ({ kind: 'location', ...locationRef(l) })),
    ...opened.cancelled.map((t): CancelledItem => ({ kind: 'repo', repo: repoLabel(t) })),
  ];

  return {
    name: req.name,
    updated: refsFor(updated),
    unchanged: outcomes.flatMap((o) => (o.kind === 'unchanged' ? [locationRef(o.location)] : [])),
    ...(outcomes.some((o) => o.kind === 'removed') ? { removed: outcomes.flatMap((o) => (o.kind === 'removed' ? [locationRef(o.location)] : [])) } : {}),
    prs: present.flatMap((o) => (o.kind === 'pr' ? [o.pr] : [])),
    no_pr: present.flatMap((o) => (o.kind === 'no_pr' ? [{ repo: o.repo, reason: 'NO_DIFF_VS_BASE' as const, ...(o.skipped.length === 0 ? {} : { keep_lock_skipped: o.skipped }) }] : [])),
    failed: [
      ...failedLocations,
      ...present.flatMap((o): FailedItem[] => (o.kind === 'failed' ? [{ kind: 'repo', repo: o.repo, code: o.code }] : [])),
    ],
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(cancelled.length > 0 ? { cancelled } : {}),
  };
}

// ---------------------------------------------------------------------------
// Real environment
// ---------------------------------------------------------------------------

/** The real GitHub API through the user's own `gh` login, or `undefined` when `gh` is not installed. */
export function realGithub(): GithubApi | undefined {
  const gh = resolveGh();
  // Asynchronous: the screen keeps drawing (and reading keys) while `gh` runs, and calls can overlap.
  return gh === null ? undefined : createGhApi(spawnGhRunnerAsync(gh));
}

/** The real `SetEnv`: one unlock per run through the same co-decrypt path `capy edit` uses, the real cache, the real `gh`. */
export function createSetEnv(orgId: string, userId: string, client: ServiceClient): SetEnv {
  return {
    client,
    orgId,
    openKeys: () =>
      createRunKeyResolver(orgId, userId, {
        // The unlock is one call: a 429 on it is waited out (bounded) before every location fails with the same code.
        coDecrypt: (oid, ct) => retryOnRateLimit(() => client.coDecrypt(oid, ct).then((r) => r.plaintext)),
        wrapOuterLayer: (oid, pt) => client.wrapOuterLayer(oid, pt).then((r) => r.ciphertext),
      }),
    writeCache: writeKeepCache,
    github: realGithub,
    branchName: () => newPrBranchName(),
  };
}

/**
 * Dry run: would the PR for `target` carry a keep.lock that disagrees with the
 * server's about other variables? Read-only. `false` when GitHub cannot be read
 * or the server's keep is unknown.
 */
export async function previewDivergence(
  github: GithubApi | undefined,
  target: RepoTarget,
  base: string | undefined,
  name: string,
  previews: ReadonlyArray<{ readonly location: SetLocation; readonly serverKeep: KeepFile | undefined }>,
): Promise<boolean> {
  if (github === undefined || base === undefined) return false;
  const files = target.files.filter((f) => previews.some((p) => p.location.project_id === f.project_id));
  if (files.length === 0) return false;
  const specs = files.map((f): KeepLockFileSpec => ({
    path: keepLockPathOf(f.path),
    records: [],
    localKeep: { version: '3.0', org_id: '', project_id: f.project_id, project_name: f.project_name, variables: {} },
  }));
  const read = await readKeepLockBases(github, { owner: target.owner, name: target.name }, base, specs);
  if (!read.ok) return false;
  return files.some((f, i) => {
    const before = read.bases[i];
    return (
      before.existed &&
      previews
        .filter((p) => p.location.project_id === f.project_id && p.serverKeep !== undefined)
        .some((p) => keepDiverged(before.keep, p.serverKeep as KeepFile, name, [p.location.branch]))
    );
  });
}
