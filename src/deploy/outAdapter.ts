/** Turns a connector's `out` section into an ordinary deploy adapter, so `capy deploy` has one way of delivering. Knows no provider. */
import { OptionUse, PullRequestFact, type KeyConnector, type Out, type OutCheck, type OutPlace, type OutRelease, type TextDelivery } from '../flow/connector';
import { CapyError, ERROR_CODES, type ErrorCode } from '../types/index';
import type { AdapterCallContext, DeployAdapter, DeployContext, DeployResult, DeployStep, PreflightResult, RemoveOfferContext, RemoveOfferResult, TargetConfig } from './adapter';
import { hasCommentedLines, mergeValueLines, mismatchedDeliveredValues, quoteDotenvValue, removeManagedValuesBlock, splitManagedBlock } from './envBlock';
import { repoRelPath } from './git';
import { fieldAt, filled, optionsFill, outSender, ownAddressProblem, OutFailure, OutIssue, present, type FetchLike, type OutSend } from './outSend';
import { deliveredValuesFor, prepareDelivery } from './prepareDelivery';
import { watchPathsExcludeKeep } from './watchPaths';
import type { GetDirectionalSecretOptions } from '../system/systemStore';

type Options = Readonly<Record<string, unknown>>;
type TextPlace = OutPlace & Readonly<{ text: TextDelivery }>;
/** The key for one command. `address` is the server it was checked for, and null when that doesn't apply. */
export type OutKey =
  | Readonly<{ ok: true; key: string; address: string | null }>
  | Readonly<{ ok: false; code: ErrorCode; reason: string }>;

export type OutDeps = Readonly<{
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: string) => void;
  savedKey?: (name: string, shared: string, opts: GetDirectionalSecretOptions) => Promise<string | null>;
}>;

const POLL_MS = 3_000;
const LONGEST_RELEASE_MS = 600_000;

/** The first place that needs nothing the target lacks and knows everything it has. Null leaves the target where it is today. */
export function placeFor(out: Out, options: Options): OutPlace | null {
  const given = Object.keys(options).filter(name => present(options[name]));
  return out.places.find(place =>
    given.every(name => Object.hasOwn(place.options, name)) &&
    Object.entries(place.options).every(([name, use]) => use !== OptionUse.Required || given.includes(name))) ?? null;
}
const isText = (place: OutPlace | null): place is TextPlace => place?.text !== undefined;

/** Whether this connector can take over a saved target. */
// shortcut: places that keep one record per variable are left to the built-in adapter until outRecords.ts is here.
export const canDeliver = (out: Out, options: Options): boolean => isText(placeFor(out, options));

type Settled<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; failure: OutFailure }>;
/** A provider's failure as a value. Anything else is a bug and keeps going. */
const settle = <T>(work: Promise<T>): Promise<Settled<T>> => work.then(
  value => ({ ok: true as const, value }),
  (error: unknown) => {
    if (error instanceof OutFailure) return { ok: false as const, failure: error };
    throw error;
  });

class CheckFailed extends Error {
  constructor(readonly otherwise: string) { super(otherwise); this.name = 'CheckFailed'; }
}

export function connectorAdapter(connector: KeyConnector & Readonly<{ out: Out }>, options: Options, deps: OutDeps = {}): DeployAdapter {
  const { out, label, id } = connector;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));

  const ownAddress = (at: Options): string | null => typeof out.address === 'string' ? null : String(at[out.address.option] ?? '').trim();
  const addressProblem = (at: Options): string | null => {
    if (typeof out.address === 'string') return null;
    const problem = ownAddressProblem(at[out.address.option]);
    return problem === null ? null : `${out.address.option}: ${problem}`;
  };
  const keyPage = (at: Options): string => out.key.page.startsWith('/') ? ownAddress(at)!.replace(/\/+$/, '') + out.key.page : out.key.page;

  const findKey = async (at: Options, ctx: AdapterCallContext): Promise<OutKey> => {
    const mine = (deps.env ?? process.env)[out.key.variable]?.trim();
    if (mine) return { ok: true, key: mine, address: null };
    const address = ownAddress(at);
    try {
      const savedKey = deps.savedKey ?? (await import('../system/systemStore')).getDirectionalConnectorSecret;
      const key = await savedKey(out.key.saved, out.key.shared, {
        orgId: ctx.orgId, devMode: ctx.devMode, interactive: ctx.interactive ?? false, missingWithFallbackCode: ERROR_CODES.DEPLOY_KEY_MISSING,
        ...(typeof out.address === 'string' ? {} : { address: { name: out.address.saved, value: address! }, helpBaseUrl: address! }),
      });
      // COPY-FLAG: minimal neutral wording, here and below.
      return key ? { ok: true, key, address } : { ok: false, code: ERROR_CODES.DEPLOY_KEY_MISSING, reason: `no ${label} key is saved for this organization. Save one with \`capy system set ${out.key.saved}\`` };
    } catch (error) {
      if (error instanceof CapyError) return { ok: false, code: error.code as ErrorCode, reason: error.message };
      throw error;
    }
  };
  /** The key found at the start of the command, unless the target has moved to another server since. */
  const keyFor = (at: Options, ctx: AdapterCallContext): Promise<OutKey> => {
    const held = ctx.resolvedOutKey;
    return held && !(held.ok && held.address !== null && held.address !== ownAddress(at)) ? Promise.resolve(held) : findKey(at, ctx);
  };

  const describe = ({ code, status }: OutFailure): string => {
    const answer = status === undefined ? '' : ` (HTTP ${status})`;
    switch (code) {
      case OutIssue.KeyRejected: return `${label} didn't accept the key${answer}`;
      case OutIssue.NotFound: return `${label} has no such place${answer}. Check the target's settings`;
      case OutIssue.Refused: return `${label} refused the request${answer}`;
      case OutIssue.Unreachable: return `${label} didn't give a clear answer${answer}`;
      case OutIssue.BadReply: return `${label} answered with something Capy can't read${answer}`;
      default: return `${label} didn't take the delivery${answer}`;
    }
  };

  type Ready = Readonly<{ ok: true; place: TextPlace; send: OutSend }>;
  type NotReady = Readonly<{ ok: false; code: ErrorCode; reason: string; hint?: string }>;
  const ready = async (config: TargetConfig, ctx: AdapterCallContext): Promise<Ready | NotReady> => {
    const place = placeFor(out, config.options);
    if (!isText(place)) return { ok: false, code: ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, reason: `these settings don't name one place in ${label}`, hint: `Run \`capy deploy --edit ${config.name}\` to fix.` };
    const problem = addressProblem(config.options);
    if (problem !== null) return { ok: false, code: ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, reason: problem, hint: `Run \`capy deploy --edit ${config.name}\` to fix.` };
    const key = await keyFor(config.options, ctx);
    if (!key.ok) return { ...key, hint: `A ${label} key is made at ${keyPage(config.options)}` };
    return { ok: true, place, send: outSender(out, config.options, key.key, { ...(deps.fetch && { fetch: deps.fetch }), sleep }) };
  };

  type Current = Readonly<{ reply: unknown; text: string | null }>;
  const readText = async ({ send, place: { text } }: Ready): Promise<Current> => {
    const reply = await send(text.read, {});
    const value = fieldAt(reply, text.field);
    // A missing field isn't an empty one. Writing then could replace variables nobody saw.
    if (value !== null && typeof value !== 'string') throw new OutFailure(OutIssue.BadReply);
    return { reply, text: value };
  };

  const holds = (check: OutCheck, reply: unknown, base: string | undefined, lock: string): boolean => {
    const value = check.fields.map(field => fieldAt(reply, field)).find(present);
    switch (check.fact) {
      case PullRequestFact.MergesHere: return base !== undefined && value === base;
      case PullRequestFact.WatchesLock:
        return value === undefined || (Array.isArray(value) && value.every(path => typeof path === 'string') && !watchPathsExcludeKeep(value, lock));
      case undefined: return check.is === undefined ? value !== undefined : value === check.is;
    }
  };
  /** Every check, before anything is written. Throws the first that doesn't hold. */
  const runChecks = async ({ send, place }: Ready, current: Current, pullRequest: Readonly<{ base: string | undefined; lock: string }> | null): Promise<void> => {
    for (const check of place.checks) {
      if (check.pullRequest && pullRequest === null) continue;
      const reply = check.read ? await send(check.read, {}) : current.reply;
      if (!holds(check, reply, pullRequest?.base, pullRequest?.lock ?? '')) throw new CheckFailed(check.otherwise);
    }
  };
  type Looked = Readonly<{ ok: true; current: Current }> | NotReady;
  const look = async (at: Ready, pullRequest: Parameters<typeof runChecks>[2]): Promise<Looked> => {
    try {
      const current = await readText(at);
      await runChecks(at, current, pullRequest);
      return 'code' in splitManagedBlock(current.text)
        ? { ok: false, code: ERROR_CODES.DEPLOY_CHECK_FAILED, reason: `Capy's part of the ${label} variables was edited by hand, so Capy won't guess which lines are its own` }
        : { ok: true, current };
    } catch (error) {
      if (error instanceof CheckFailed) return { ok: false, code: ERROR_CODES.DEPLOY_CHECK_FAILED, reason: error.otherwise };
      if (error instanceof OutFailure) return { ok: false, code: error.code, reason: describe(error) };
      throw error;
    }
  };

  const saveText = async (at: Ready, current: Current, next: string): Promise<Settled<true>> => {
    const { send, place: { text } } = at;
    const reads = Array.from(JSON.stringify(text.write.json).matchAll(/\{read\.([\w.-]+)\}/g), m => m[1]);
    const back = Object.fromEntries(reads.map(field => ['read.' + field, fieldAt(current.reply, field)]));
    const saved = await settle(send(text.write, { ...back, text: next }));
    if (!saved.ok && !saved.failure.uncertain) return saved;
    // Even without an answer it may have been saved, so what is there now decides.
    const after = await settle(readText(at));
    if (!after.ok) return { ok: false, failure: new OutFailure(after.failure.code, after.failure.status, true) };
    return after.value.text === next ? { ok: true, value: true } : { ok: false, failure: new OutFailure(OutIssue.BadReply, undefined, true) };
  };

  type Followed = Readonly<{ kind: 'done' | 'failed' | 'late' | 'started' }> | Readonly<{ kind: 'error'; failure: OutFailure }>;
  const startRelease = async ({ send }: Ready, { request, follow }: OutRelease): Promise<Followed> => {
    const rows = async (): Promise<readonly unknown[]> => {
      const reply = await send(follow!.list, {});
      const list = follow!.items === undefined ? reply : fieldAt(reply, follow!.items);
      if (!Array.isArray(list)) throw new OutFailure(OutIssue.BadReply);
      return list;
    };
    const watch = async (before: ReadonlySet<unknown>, deadline: number): Promise<Followed> => {
      const ours = (await rows()).find(row => present(fieldAt(row, follow!.id)) && !before.has(fieldAt(row, follow!.id)));
      const state = fieldAt(ours, follow!.status);
      if (typeof state === 'string' && follow!.done.includes(state)) return { kind: 'done' };
      if (typeof state === 'string' && follow!.failed.includes(state)) return { kind: 'failed' };
      if (now() >= deadline) return { kind: 'late' };
      await sleep(POLL_MS);
      return watch(before, deadline);
    };
    const run = async (): Promise<Followed> => {
      const before = follow ? new Set((await rows()).map(row => fieldAt(row, follow.id))) : new Set<unknown>();
      await send(request, {});
      if (!follow) return { kind: 'started' };
      log(`  · ${label} started the deployment, waiting for it to finish…`);
      return watch(before, now() + LONGEST_RELEASE_MS);
    };
    const ran = await settle(run());
    return ran.ok ? ran.value : { kind: 'error', failure: ran.failure };
  };
  const releaseStep = (followed: Followed): DeployStep => {
    const step = { label: 'deployment' };
    switch (followed.kind) {
      case 'done': return { ...step, status: 'ok', detail: 'finished' };
      case 'started': return { ...step, status: 'ok', detail: 'started' };
      case 'failed': return { ...step, status: 'fail', code: ERROR_CODES.DEPLOY_RELEASE_FAILED, detail: `failed. The new values are saved. Open ${label} to see why` };
      case 'late': return { ...step, status: 'fail', code: ERROR_CODES.DEPLOY_RELEASE_UNCONFIRMED, detail: `not finished after ${LONGEST_RELEASE_MS / 60_000} minutes. The new values are saved. Check it in ${label}` };
      case 'error': return { ...step, status: 'fail', code: followed.failure.code, detail: `${describe(followed.failure)}. The new values are saved${followed.failure.uncertain ? `, and a deployment may have started. Check it in ${label}` : ''}` };
    }
  };

  const deploy = async (config: TargetConfig, ctx: DeployContext): Promise<DeployResult> => {
    const stop = (steps: readonly DeployStep[], step: DeployStep): DeployResult => ({ ok: false, steps: [...steps, step] });
    const delivered = deliveredValuesFor(config, ctx.env);
    if (!delivered.ok) return stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VARS_MISSING, detail: `missing in branch ${config.branch}: ${delivered.missing.join(', ')}` });
    const at = await ready(config, ctx);
    if (!at.ok) return stop([], { label, status: 'fail', code: at.code, detail: at.reason });
    // The pull request's own checks ran in preflight, before anything was decrypted.
    const looked = await look(at, null);
    if (!looked.ok) return stop([], { label, status: 'fail', code: looked.code, detail: looked.reason });
    const prepared = prepareDelivery(config, ctx, looked.current.text, delivered.values, result => result);
    if (prepared.kind === 'stop') return prepared.result([], 'variables');
    const skipped = prepared.skipped.length ? { skipped: prepared.skipped } : {};

    const { reserved } = at.place.text;
    const lines = prepared.deliver.map(({ name, value }) => {
      const quoted = reserved.some(part => value.includes(part)) ? null : quoteDotenvValue(value);
      return { name, line: quoted === null ? null : `${name}=${quoted}` };
    });
    const unusable = lines.filter(({ line }) => line === null).map(({ name }) => name);
    if (unusable.length) return { ...stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED, detail: `${label} would change the value of ${unusable.join(', ')}, so nothing was written` }), ...skipped };
    const next = mergeValueLines(looked.current.text, lines.flatMap(({ name, line }) => line === null ? [] : [{ name, line }]), prepared.merge);
    if (next === null) return { ...stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_CHECK_FAILED, detail: `Capy's part of the ${label} variables was edited by hand` }), ...skipped };
    const misread = mismatchedDeliveredValues(next, prepared.deliver);
    if (misread.length) return { ...stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED, detail: `these wouldn't read back as written, so nothing was written: ${misread.join(', ')}` }), ...skipped };

    const saved = await saveText(at, looked.current, next);
    if (!saved.ok) return { ...stop([], { label: 'variables', status: 'fail', code: saved.failure.code,
      detail: describe(saved.failure) + (saved.failure.uncertain ? `. The variables may have changed. Check them in ${label}, then run this again` : '') }), ...skipped };
    const steps: readonly DeployStep[] = [{ label: 'variables', status: 'ok', detail: `${prepared.deliver.length} written` }];
    const epilogue = `  To undo this delivery:  capy deploy targets-remove ${config.name}`;
    const { release } = at.place;
    if (ctx.secretsOnly || ctx.noDeploy || !release) {
      const detail = ctx.secretsOnly || !release ? 'starts when the pull request is merged' : '--no-deploy';
      return { ok: true, steps: [...steps, { label: 'deployment', status: 'skip', detail }], epilogue, ...skipped };
    }
    const step = releaseStep(await startRelease(at, release));
    return { ok: step.status !== 'fail', steps: [...steps, step], epilogue, ...skipped };
  };

  const preflight: DeployAdapter['preflight'] = async (config, ctx): Promise<PreflightResult> => {
    if (config.vars.length === 0) return { ok: false, code: ERROR_CODES.DEPLOY_REMOVES_ALL_VARS, reason: 'this target has no variables to deliver', hint: `Run \`capy deploy --edit ${config.name}\` and select at least one.` };
    const at = await ready(config, ctx);
    if (!at.ok) return at;
    const looked = await look(at, config.mode === 'ci' ? { base: config.gitBaseBranch, lock: ctx.keepLockPath ?? repoRelPath(ctx.cwd, 'keep.lock') } : null);
    return looked.ok ? { ok: true } : looked;
  };

  const onRemove = async (config: TargetConfig, ctx: RemoveOfferContext): Promise<RemoveOfferResult> => {
    const left = (code: string, why: string): RemoveOfferResult => ({ ok: false, code, detail: `The ${label} variables were left as they are: ${why}.`,
      manualHint: `To do it by hand, open the variables in ${label} and delete the part between the two capy:managed lines.` });
    const at = await ready(config, ctx);
    if (!at.ok) return left(at.code, at.reason);
    const read = await settle(readText(at));
    if (!read.ok) return left(read.failure.code, describe(read.failure));
    const { text } = read.value;
    const split = splitManagedBlock(text);
    const without = removeManagedValuesBlock(text);
    if ('code' in split || !without.ok) return left(ERROR_CODES.DEPLOY_CHECK_FAILED, "Capy's part was edited by hand");
    if (!split.hadBlock && !hasCommentedLines(text)) return { ok: true, code: 'nothing_to_remove', detail: `Capy has nothing to remove in ${label}.` };
    if (!ctx.interactive) return left('non_interactive', 'Capy asks before it removes them, and nobody can answer here');
    if (!await ctx.confirm(`Also remove the variables Capy put in ${label} for "${config.name}"?`)) return left('declined', 'you chose to keep them');
    // The same checks as a delivery, since this writes the whole text too.
    const looked = await look(at, null);
    if (!looked.ok) return left(looked.code, looked.reason);
    if (looked.current.text !== text) return left('changed', 'they changed in the meantime');
    const saved = await saveText(at, looked.current, without.env);
    if (!saved.ok) return { ...left(saved.failure.code, describe(saved.failure)), ...(saved.failure.uncertain ? { detail: `${describe(saved.failure)}. Check the variables in ${label}.` } : {}) };
    if (ctx.noDeploy || !at.place.release) return { ok: true, code: 'stripped', detail: `Removed Capy's variables from ${label}. They stay in use until the next deployment.` };
    const step = releaseStep(await startRelease(at, at.place.release));
    return { ok: step.status !== 'fail', code: step.status === 'fail' ? step.code! : 'stripped', detail: `Removed Capy's variables from ${label}. Deployment: ${step.detail}.` };
  };

  return {
    id,
    label,
    description: `Delivers values to ${label}`,
    varKind: 'runtime',
    defaultMode: 'ci',
    ...(placeFor(out, options)?.release ? {} : { ciOnly: true }),
    needsDeployToken: false,
    readsLiveValues: true,
    requires: { binaries: [] },
    detect: async () => ({}),
    resolveAccess: async (_, target, ctx) => addressProblem(target.options) === null ? { resolvedOutKey: await findKey(target.options, ctx) } : {},
    deliveryRef: at => {
      const place = placeFor(out, at);
      return place ? filled(place.ref, optionsFill(at)) as Record<string, string> : undefined;
    },
    preflight,
    deploy,
    onRemove,
  };
}
