/** Turns a connector's `out` section into an ordinary deploy adapter, so `capy deploy` has one way of delivering. Knows no provider. */
import { OptionUse, PullRequestFact, Ticked, type KeyConnector, type Out, type OutCheck, type OutPlace, type OutRelease, type RecordDelivery, type TextDelivery } from '../flow/connector';
import { parse as parseDotenv } from 'dotenv';
import { CapyError, ERROR_CODES, type ErrorCode } from '../types/index';
import { hiddenLog } from './hiddenLog';
import type { AdapterCallContext, DeployAdapter, DeployContext, DeployResult, DeployStep, DeployWarning, PreflightResult, RemoveOfferContext, RemoveOfferResult, TargetConfig } from './adapter';
import { envProblems, hasCommentedLines, hidesVariables, mergeValueLines, mismatchedDeliveredValues, quoteDotenvValue, removeManagedValuesBlock, splitManagedBlock } from './envBlock';
import { repoRelPath } from './git';
import { fieldAt, filled, optionsFill, outSender, ownAddressProblem, OutFailure, OutIssue, present, reservedIn, type FetchLike, type OutSend } from './outSend';
import { applyRecords, planRecords } from './outRecords';
import type { Classification } from './classify';
import { deliveredValuesFor, prepareDelivery } from './prepareDelivery';
import { isAddressRefusal } from './serverUrl';
import { watchPathsExcludeKeep } from './watchPaths';
import type { GetDirectionalSecretOptions } from '../system/systemStore';

type Options = Readonly<Record<string, unknown>>;
/** The key for one command. `address` is the server it was checked for, and null when that doesn't apply. */
export type OutKey =
  | Readonly<{ ok: true; key: string; address: string | null; saved?: true }>
  | Readonly<{ ok: false; code: ErrorCode; reason: string }>;

export type OutDeps = Readonly<{
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: string) => void;
  /** A person just agreed to send the key to this target's address, so it may be used before it is saved. */
  approved?: boolean;
  /** A person can say which of several saved keys to use, though this command asks nothing else about keys. */
  asksWhichKey?: boolean;
  /** Nothing says yet where to look at the provider, so the key decides what is listed. A person chooses it, even the only one. */
  keyOpensList?: boolean;
  savedKey?: (name: string, shared: string, opts: GetDirectionalSecretOptions) => Promise<string | null>;
  checkAddress?: (name: string, address: Readonly<{ name: string; value: string; approved?: boolean }>, opts: Pick<GetDirectionalSecretOptions, 'orgId' | 'devMode' | 'interactive'>) => Promise<void>;
}>;

const POLL_MS = 3_000;
const RELEASE_SECONDS = 600;

/** What a saved target may say for any provider. `tokenEnv` names the variable that holds its key. */
export const COMMON_OPTIONS: readonly string[] = ['tokenEnv', 'timeoutSeconds'];
/** How long to follow a deployment, or null when the target's own number isn't one. */
const releaseSeconds = ({ timeoutSeconds: own }: Options): number | null =>
  !present(own) ? RELEASE_SECONDS : typeof own === 'number' && Number.isInteger(own) && own > 0 ? own : null;

/** The first place that needs nothing the target lacks and knows everything it has. Null leaves the target where it is today. */
export function placeFor(out: Out, options: Options): OutPlace | null {
  const given = Object.keys(options).filter(name => present(options[name]) && !COMMON_OPTIONS.includes(name));
  return out.places.find(place =>
    given.every(name => Object.hasOwn(place.options, name)) &&
    Object.entries(place.options).every(([name, use]) => use !== OptionUse.Required || given.includes(name))) ?? null;
}
type Settled<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; failure: OutFailure }>;
/** A provider's failure as a value. Anything else is a bug and keeps going. */
const settle = <T>(work: Promise<T>): Promise<Settled<T>> => work.then(
  value => ({ ok: true as const, value }),
  (error: unknown) => {
    if (error instanceof OutFailure) return { ok: false as const, failure: error };
    throw error;
  });

class CheckFailed extends Error {
  /** `failure`: the check's own request was refused, so it may be the key and not what the check is about. */
  constructor(readonly otherwise: string, readonly failure?: OutFailure) { super(otherwise); this.name = 'CheckFailed'; }
}

async function askToReplaceHidden(label: string, names: readonly string[]): Promise<boolean> {
  const { default: inquirer } = await import('inquirer');
  const { yes } = await inquirer.prompt([{ type: 'confirm', name: 'yes', default: false,
    message: `${label} hides the current value of ${names.join(', ')}, so Capy can't compare it. Replace it?` }]);
  return yes === true;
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

  const findSavedKey = async (at: Options, address: string | null, ctx: AdapterCallContext): Promise<OutKey> => {
    try {
      const savedKey = deps.savedKey ?? (await import('../system/systemStore')).getDirectionalConnectorSecret;
      const key = await savedKey(out.key.saved, out.key.shared, {
        orgId: ctx.orgId, devMode: ctx.devMode, interactive: ctx.interactive ?? false, missingWithFallbackCode: ERROR_CODES.DEPLOY_KEY_MISSING,
        otherKeys: async store => (await import('../flow/savedKeys')).keyPicker(store, connector.service, { canAsk: ctx.interactive === true || deps.asksWhichKey === true, always: deps.keyOpensList === true, label: ctx.keyLabel }),
        ...(ctx.keyLabel !== undefined && { onlyOtherKeys: true }),
        ...(typeof out.address === 'string' ? {} : { address: { name: out.address.saved, value: address!, ...(deps.approved && { approved: true }) }, helpBaseUrl: address! }),
      });
      // COPY-FLAG: minimal neutral wording, here and below.
      return key ? { ok: true, key, address, saved: true } : { ok: false, code: ERROR_CODES.DEPLOY_KEY_MISSING, reason: `no ${label} key is saved for this organization` };
    } catch (error) {
      if (error instanceof CapyError) return { ok: false, code: error.code as ErrorCode, reason: error.message };
      throw error;
    }
  };
  /** The key in the variable this target names. Null when it isn't set, or when nobody here can check where it would go. */
  const findNamedKey = async (at: Options, address: string | null, ctx: AdapterCallContext): Promise<OutKey | null> => {
    const name = typeof at.tokenEnv === 'string' ? at.tokenEnv.trim() : '';
    const key = name && (deps.env ?? process.env)[name]?.trim();
    if (!key) return null;
    if (typeof out.address === 'string') return { ok: true, key, address };
    try {
      // The repository names both the variable and the server, so without this it could send any of them anywhere.
      const check = deps.checkAddress ?? (await import('../system/systemStore')).checkKeyAddress;
      await check(name, { name: out.address.saved, value: address!, ...(deps.approved && { approved: true }) }, { orgId: ctx.orgId, devMode: ctx.devMode, interactive: ctx.interactive ?? false });
      return { ok: true, key, address };
    } catch (error) {
      if (!(error instanceof CapyError)) throw error;
      return isAddressRefusal(error.code) ? { ok: false, code: error.code as ErrorCode, reason: error.message } : null;
    }
  };
  /** The key the target names, else the organization's, else the one in this computer's environment. */
  const findKey = async (at: Options, ctx: AdapterCallContext): Promise<OutKey> => {
    const address = ownAddress(at);
    if (ctx.keyLabel !== undefined) return findSavedKey(at, address, ctx);
    const named = await findNamedKey(at, address, ctx);
    if (named) return named;
    const saved = await findSavedKey(at, address, ctx);
    // A refused address is refused for every key, not only for the saved one.
    if (saved.ok || isAddressRefusal(saved.code)) return saved;
    const mine = (deps.env ?? process.env)[out.key.variable]?.trim();
    return mine ? { ok: true, key: mine, address } : saved;
  };
  /** The key found at the start of the command, unless the target has moved to another server since. */
  const keyFor = (at: Options, ctx: AdapterCallContext): Promise<OutKey> => {
    const held = ctx.resolvedOutKey;
    return held && !(held.ok && held.address !== null && held.address !== ownAddress(at)) ? Promise.resolve(held) : findKey(at, ctx);
  };

  const describe = ({ code, status }: Pick<OutFailure, 'code' | 'status'>): string => {
    const answer = status === undefined ? '' : ` (HTTP ${status})`;
    switch (code) {
      case OutIssue.KeyRejected: return `${label} didn't accept the key${answer}`;
      case OutIssue.NotFound: return `${label} has no such place${answer}`;
      case OutIssue.Refused: return `${label} refused the request${answer}`;
      case OutIssue.Unreachable: return `${label} didn't give a clear answer${answer}`;
      case OutIssue.BadReply: return `${label} answered with something Capy can't read${answer}`;
      case ERROR_CODES.DEPLOY_LIST_INCOMPLETE: return `${label} didn't list every variable, so Capy can't tell what is already there`;
      case ERROR_CODES.DEPLOY_ENVIRONMENT_UNKNOWN: return `Capy can't find this environment in ${label}`;
      case ERROR_CODES.DEPLOY_WRITE_REFUSED: return `${label} listed the variable as failed`;
      case ERROR_CODES.DEPLOY_VALUE_NOT_KEPT: return `${label} holds something else now`;
      case ERROR_CODES.DEPLOY_SPLIT_NOT_RESTORED: return `this environment was taken off a shared variable, and it may have none now. Deploy again to give it one`;
      default: return `${label} didn't take the delivery${answer}`;
    }
  };

  /** What the person can do about it. Undefined when the reason already says so. */
  const nextStep = (code: ErrorCode, { name, options: at }: TargetConfig): string | undefined => {
    const keyHelp = `A ${label} key is made at ${keyPage(at)}`;
    switch (code) {
      case OutIssue.KeyRejected: return `Save a new key with \`capy system set ${out.key.saved}\`. ${keyHelp}`;
      case ERROR_CODES.DEPLOY_KEY_MISSING: return `Save one with \`capy system set ${out.key.saved}\`. ${keyHelp}`;
      case ERROR_CODES.SAVED_KEY_CHOICE_REQUIRED: return `Run this in a terminal to choose one, deploy with --key <label>, or save the one to always use with \`capy system set ${out.key.saved}\``;
      case ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY: return `Ask an organization admin to run this, or set ${out.key.variable} first. ${keyHelp}`;
      case ERROR_CODES.SYSTEM_STORE_ADDRESS_DIFFERS:
      case ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING:
        return typeof out.address === 'string' ? undefined : `If ${ownAddress(at)} is your ${label} server, save it with \`capy system set ${out.address.saved}\``;
      case OutIssue.NotFound:
      case ERROR_CODES.DEPLOY_ENVIRONMENT_UNKNOWN:
      case ERROR_CODES.DEPLOY_TARGET_INCOMPLETE: return `Run \`capy deploy --edit ${name}\` to fix this target`;
      case OutIssue.Refused: return `Check in ${label} that the key may change variables, then run this again`;
      case OutIssue.Unreachable: return 'Run this again in a few minutes';
      case ERROR_CODES.DEPLOY_LIST_INCOMPLETE: return `Use a key that can see every variable. If there are too many to list, set these by hand in ${label}`;
      case OutIssue.BadReply:
      case ERROR_CODES.DEPLOY_WRITE_REFUSED:
      case ERROR_CODES.DEPLOY_VALUE_NOT_KEPT: return `Check the variables in ${label}, then run this again`;
      case ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED: return 'Change the value, or take the variable out of this target';
      default: return undefined;
    }
  };
  const withNext = (reason: string, code: ErrorCode, config: TargetConfig): string => [reason, nextStep(code, config)].filter(present).join('. ');

  type Ready = Readonly<{ ok: true; config: TargetConfig; place: OutPlace; send: OutSend }>;
  type NotReady = Readonly<{ ok: false; code: ErrorCode; reason: string; hint?: string }>;
  const ready = async (config: TargetConfig, ctx: AdapterCallContext): Promise<Ready | NotReady> => {
    const place = placeFor(out, config.options);
    if (!place) return { ok: false, code: ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, reason: `these settings don't name one place in ${label}`, hint: nextStep(ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, config) };
    const problem = addressProblem(config.options);
    if (problem !== null) return { ok: false, code: ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, reason: problem, hint: nextStep(ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, config) };
    if (releaseSeconds(config.options) === null) return { ok: false, code: ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, reason: 'timeoutSeconds must be a whole number above 0', hint: nextStep(ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, config) };
    const key = await keyFor(config.options, ctx);
    if (!key.ok) return { ...key, hint: nextStep(key.code, config) };
    return { ok: true, config, place, send: outSender(out, config.options, key.key, { ...(deps.fetch && { fetch: deps.fetch }), sleep }) };
  };

  type Current = Readonly<{ reply: unknown; text: string | null }>;
  const readText = async ({ send }: Ready, text: TextDelivery): Promise<Current> => {
    const reply = await send(text.read, {});
    const value = fieldAt(reply, text.field);
    // A missing field isn't an empty one. Writing then could replace variables nobody saw.
    if (value !== null && typeof value !== 'string') throw new OutFailure(OutIssue.BadReply);
    if (hidesVariables(value)) throw new OutFailure(ERROR_CODES.DEPLOY_LIST_INCOMPLETE);
    return { reply, text: value };
  };

  /** `1.2.3` or `v1.2.3-beta`. Null when it isn't a version. */
  const versionOf = (value: unknown): readonly number[] | null => typeof value === 'string' ? /^v?(\d+)\.(\d+)\.(\d+)(?!\d)/.exec(value.trim())?.slice(1).map(Number) ?? null : null;
  const reaches = (value: unknown, atLeast: string): boolean => {
    const [has, needs] = [versionOf(value), versionOf(atLeast)!];
    const differs = needs.findIndex((part, i) => part !== has?.[i]);
    return has !== null && (differs === -1 || has[differs] > needs[differs]);
  };
  const holds = (check: OutCheck, reply: unknown, base: string | undefined, lock: string): boolean => {
    const value = check.fields.length ? check.fields.map(field => fieldAt(reply, field)).find(present) : reply;
    if (check.atLeast !== undefined) return reaches(value, check.atLeast);
    switch (check.fact) {
      case PullRequestFact.MergesHere: return base !== undefined && value === base;
      case PullRequestFact.WatchesLock:
        return value === undefined || (Array.isArray(value) && value.every(path => typeof path === 'string') && !watchPathsExcludeKeep(value, lock));
      case undefined: return check.is === undefined ? present(value) : value === check.is;
    }
  };
  const said = ({ otherwise, code }: OutCheck): string => code ? `${otherwise} (${code})` : otherwise;
  /** Every check, before anything is written. Throws the first that doesn't hold, and answers those that only warn. */
  const runChecks = async ({ send, place }: Ready, delivered: unknown, pullRequest: Readonly<{ base: string | undefined; lock: string }> | null): Promise<readonly DeployWarning[]> => {
    const run = async (check: OutCheck): Promise<readonly DeployWarning[]> => {
      if ((check.pullRequest && pullRequest === null) || (check.when && fieldAt(delivered, check.when.field) !== check.when.is)) return [];
      const warning: DeployWarning = { code: ERROR_CODES.DEPLOY_CHECK_FAILED, names: [], message: said(check) };
      const asked = check.read ? await settle(send(check.read, {})) : { ok: true as const, value: delivered };
      if (!asked.ok && check.warn) return [warning];
      if (!asked.ok) throw asked.failure.status === 403 || asked.failure.status === 404 ? new CheckFailed(said(check), asked.failure) : asked.failure;
      const reply = asked.value;
      if (holds(check, reply, pullRequest?.base, pullRequest?.lock ?? '')) return [];
      if (check.warn) return [warning];
      throw new CheckFailed(said(check));
    };
    // One at a time, so the first that doesn't hold is always the same one.
    return place.checks.reduce<Promise<readonly DeployWarning[]>>(async (before, check) => [...await before, ...await run(check)], Promise.resolve([]));
  };
  const editedByHand = `Capy's part of the ${label} variables was edited by hand, so Capy won't guess which lines are its own`;
  const restoreBlock = `Put back the two capy:managed lines in ${label}, or delete them and everything between them, then run this again`;
  type Looked = Readonly<{ ok: true; current: Current | null; warnings: readonly DeployWarning[] }> | NotReady;
  /** `current` is null when the place keeps no text. */
  const look = async (at: Ready, pullRequest: Parameters<typeof runChecks>[2]): Promise<Looked> => {
    try {
      const current = at.place.text ? await readText(at, at.place.text) : null;
      const warnings = await runChecks(at, current?.reply, pullRequest);
      const problem = current === null ? null : envProblems(current.text);
      if (problem === null) return { ok: true, current, warnings };
      return problem.code === 'malformed_block'
        ? { ok: false, code: ERROR_CODES.DEPLOY_CHECK_FAILED, reason: editedByHand, hint: restoreBlock }
        : { ok: false, code: ERROR_CODES.DEPLOY_CHECK_FAILED, reason: `${problem.names.join(', ')} is set in ${label} outside Capy's part, and could replace the new values`, hint: `Delete it in ${label}, then run this again` };
    } catch (error) {
      if (error instanceof CheckFailed) {
        const { failure, otherwise } = error;
        if (!failure) return { ok: false, code: ERROR_CODES.DEPLOY_CHECK_FAILED, reason: otherwise };
        const orKey = failure.code === OutIssue.KeyRejected ? { hint: `If that isn't it, the key may be wrong. ${nextStep(failure.code, at.config)}` } : {};
        return { ok: false, code: failure.code, reason: `${label} refused a check (HTTP ${failure.status}). ${otherwise}`, ...orKey };
      }
      if (error instanceof OutFailure) return { ok: false, code: error.code, reason: describe(error), hint: nextStep(error.code, at.config) };
      throw error;
    }
  };

  const saveText = async (at: Ready, text: TextDelivery, current: Current, next: string): Promise<Settled<true>> => {
    const { send } = at;
    const reads = Array.from(JSON.stringify(text.write.json).matchAll(/\{read\.([\w.-]+)\}/g), m => m[1]);
    const back = Object.fromEntries(reads.map(field => ['read.' + field, fieldAt(current.reply, field)]));
    const saved = await settle(send(text.write, { ...back, text: next }));
    if (!saved.ok && !saved.failure.uncertain) return saved;
    // Even without an answer it may have been saved, so what is there now decides.
    const after = await settle(readText(at, text));
    if (!after.ok) return { ok: false, failure: new OutFailure(after.failure.code, after.failure.status, true) };
    const same = after.value.text === next && reads.every(field => JSON.stringify(fieldAt(after.value.reply, field)) === JSON.stringify(fieldAt(current.reply, field)));
    return same ? { ok: true, value: true } : { ok: false, failure: new OutFailure(ERROR_CODES.DEPLOY_VALUE_NOT_KEPT, undefined, true) };
  };

  type Followed = Readonly<{ kind: 'done' | 'late' | 'started' }> | Readonly<{ kind: 'failed'; deployment: unknown }> | Readonly<{ kind: 'error'; failure: OutFailure }>;
  const startRelease = async ({ send, config }: Ready, { request, follow }: OutRelease): Promise<Followed> => {
    const rows = async (): Promise<readonly unknown[]> => {
      const reply = await send(follow!.list, {});
      const list = follow!.items === undefined ? reply : fieldAt(reply, follow!.items);
      if (!Array.isArray(list)) throw new OutFailure(OutIssue.BadReply);
      return list;
    };
    const watch = async (before: ReadonlySet<unknown>, deadline: number): Promise<Followed> => {
      // Someone else can start one at the same moment, and nothing says which is ours. So all of them have to finish.
      const ours = (await rows()).filter(row => present(fieldAt(row, follow!.id)) && !before.has(fieldAt(row, follow!.id)));
      const among = (known: readonly string[]) => (row: unknown): boolean => { const state = fieldAt(row, follow!.status); return typeof state === 'string' && known.includes(state); };
      const failed = ours.find(among(follow!.failed));
      if (failed !== undefined) return { kind: 'failed', deployment: fieldAt(failed, follow!.id) };
      if (ours.length > 0 && ours.every(among(follow!.done))) return { kind: 'done' };
      if (now() >= deadline) return { kind: 'late' };
      await sleep(POLL_MS);
      return watch(before, deadline);
    };
    const run = async (): Promise<Followed> => {
      const before = follow ? new Set((await rows()).map(row => fieldAt(row, follow.id))) : new Set<unknown>();
      await send(request, {});
      if (!follow) return { kind: 'started' };
      log(`  · ${label} started the deployment, waiting for it to finish…`);
      return watch(before, now() + releaseSeconds(config.options)! * 1000);
    };
    const ran = await settle(run());
    return ran.ok ? ran.value : { kind: 'error', failure: ran.failure };
  };
  const releaseStep = (followed: Followed, { options: at }: TargetConfig): DeployStep => {
    const step = { label: 'deployment' };
    switch (followed.kind) {
      case 'done': return { ...step, status: 'ok', detail: 'finished' };
      case 'started': return { ...step, status: 'ok', detail: 'started' };
      case 'failed': return { ...step, status: 'fail', code: ERROR_CODES.DEPLOY_RELEASE_FAILED, detail: `failed. The new values are saved. Open ${label} to see why` };
      case 'late': return { ...step, status: 'fail', code: ERROR_CODES.DEPLOY_RELEASE_UNCONFIRMED, detail: `not finished after ${releaseSeconds(at)} seconds. The new values are saved. Check it in ${label}` };
      case 'error': return { ...step, status: 'fail', code: followed.failure.code, detail: `${describe(followed.failure)}. The new values are saved${followed.failure.uncertain ? `, and a deployment may have started. Check it in ${label}` : ''}` };
    }
  };

  /** The end of a failed deployment's log, without the values in `secrets`. Undefined when it can't be read. */
  const failedLog = async ({ send, place }: Ready, followed: Followed, secrets: readonly string[]): Promise<string | undefined> => {
    const log = place.release?.follow?.log;
    if (!log || followed.kind !== 'failed') return undefined;
    const read = await settle(send(log.read, { 'deployment.id': followed.deployment }));
    const text = read.ok ? log.field === undefined ? read.value : fieldAt(read.value, log.field) : undefined;
    return typeof text === 'string' && text.trim() ? `  Last lines of the ${label} log, with the values hidden:\n\n${hiddenLog(text, secrets)}` : undefined;
  };

  const stop = (steps: readonly DeployStep[], step: DeployStep): DeployResult => ({ ok: false, steps: [...steps, step] });
  /** Starts the deployment, unless something else will. */
  const finish = async (at: Ready, steps: readonly DeployStep[], ctx: DeployContext, secrets: readonly string[]): Promise<Pick<DeployResult, 'ok' | 'steps' | 'epilogue'>> => {
    const { release } = at.place;
    if (ctx.secretsOnly || ctx.noDeploy || !release) {
      const detail = ctx.manualRelease ? `redeploy in ${label} to use the new values` : ctx.secretsOnly || !release ? 'starts when the pull request is merged' : '--no-deploy';
      return { ok: true, steps: [...steps, { label: 'deployment', status: 'skip', detail }] };
    }
    const followed = await startRelease(at, release);
    const [step, epilogue] = [releaseStep(followed, at.config), await failedLog(at, followed, secrets)];
    return { ok: step.status !== 'fail', steps: [...steps, step], ...(epilogue && { epilogue }) };
  };

  const deployRecords = async (config: TargetConfig, ctx: DeployContext, at: Ready, delivery: RecordDelivery): Promise<DeployResult> => {
    // A variable with no value in Capy yet is never written.
    const kept = config.vars.filter(name => ctx.placeholders?.includes(name) && !Object.hasOwn(ctx.env, name));
    const names = config.vars.filter(name => !kept.includes(name));
    const keptSteps: readonly DeployStep[] = kept.length ? [{ label: 'left alone', status: 'skip', detail: `no value in Capy yet: ${kept.join(', ')}` }] : [];
    const skipped = kept.length ? { skipped: kept } : {};
    if (!names.length) return { ok: true, steps: [...keptSteps], ...skipped };
    const missing = ctx.dryRun ? [] : names.filter(name => !Object.hasOwn(ctx.env, name));
    if (missing.length) return stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VARS_MISSING, detail: `missing in branch ${config.branch}: ${missing.join(', ')}` });

    const target = { delivery, options: config.options, send: at.send };
    // A dry run has no values, so it can't say which ones are unchanged.
    const planned = await planRecords(target, names, ctx.dryRun ? undefined : ctx.env);
    if (!planned.ok) return stop([], { label: 'variables', status: 'fail', code: planned.code, detail: withNext(describe(planned), planned.code, config) });
    const { changes } = planned.plan;
    const hidden = changes.filter(change => change.hidden && change.kind !== 'unchanged' && !ctx.sensitiveReplace?.delivered.includes(change.name)).map(change => change.name);
    if (ctx.dryRun) {
      const listed = (['create', 'update', 'split'] as const).map(kind => [kind, changes.filter(change => change.kind === kind).map(change => change.name)] as const)
        .filter(([, of]) => of.length).map(([kind, of]) => `${kind} ${of.join(', ')}`).join('; ');
      return { ok: true, ...skipped, steps: [{ label: 'variables', status: 'skip', detail: `dry-run, would ${listed}` }, ...keptSteps,
        ...(hidden.length ? [{ label: 'hidden values', status: 'skip' as const, detail: `would need a yes to replace: ${hidden.join(', ')}` }] : [])] };
    }
    const ask = ctx.sensitiveReplace?.ask;
    if (hidden.length && !ctx.sensitiveReplace?.allowed && !(await ask?.(hidden))) {
      return stop([], { label: 'hidden values', status: 'fail', code: ERROR_CODES.DEPLOY_HIDDEN_REPLACE_UNCONFIRMED,
        detail: `${label} hides the current value of ${hidden.join(', ')}, so nothing was written${ask ? '' : '. Pass --replace-sensitive to replace it'}` });
    }

    const { failed, written, unchanged, notVerified, different, possiblyWritten, notTried } = await applyRecords(target, planned.plan, ctx.env);
    if (failed) {
      const parts = [`${failed.name}: ${describe(failed)}`, ...(possiblyWritten.length ? ['it may have been written all the same'] : []),
        ...(written.length ? [`already written: ${written.join(', ')}`] : []), ...(notTried.length ? [`not tried: ${notTried.join(', ')}`] : []), ...[nextStep(failed.code, config)].filter(step => step !== undefined)];
      return { ...stop([], { label: 'variables', status: 'fail', code: failed.code, detail: parts.join('. ') }), ...skipped };
    }
    if (different.length) return { ...stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VALUE_NOT_KEPT, detail: withNext(`${label} holds something else for ${different.join(', ')} now`, ERROR_CODES.DEPLOY_VALUE_NOT_KEPT, config) }), ...skipped };
    const detail = [`${written.length} written to ${String(config.options[delivery.environment.option])}`, ...(unchanged.length ? [`${unchanged.length} unchanged`] : []), ...(notVerified.length ? [`could not be read back: ${notVerified.join(', ')}`] : [])].join(', ');
    return { ...await finish(at, [{ label: 'variables', status: 'ok', detail }, ...keptSteps], ctx, Object.values(ctx.env)), ...skipped };
  };

  const deployText = async (config: TargetConfig, ctx: DeployContext, at: Ready, text: TextDelivery): Promise<DeployResult> => {
    // A plain dry run has no values to compare, so it reads nothing.
    if (ctx.dryRun && ctx.targetCheck === undefined) return { ok: true, steps: [{ label: 'variables', status: 'skip', detail: `dry-run, would write ${config.vars.join(', ')}` }] };
    const delivered = deliveredValuesFor(config, ctx.env);
    if (!delivered.ok) return stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VARS_MISSING, detail: `missing in branch ${config.branch}: ${delivered.missing.join(', ')}` });
    // The pull request's own checks ran in preflight, before anything was decrypted.
    const looked = await look(at, null);
    if (!looked.ok) return stop([], { label, status: 'fail', code: looked.code, detail: [looked.reason, looked.hint].filter(present).join('. ') });
    const current = looked.current!;
    const prepared = prepareDelivery(config, ctx, current.text, delivered.values, result => result);
    if (prepared.kind === 'stop') return prepared.result([], 'variables');
    const skipped = prepared.skipped.length ? { skipped: prepared.skipped } : {};

    const reserved = reservedIn(text, current.reply);
    const lines = prepared.deliver.map(({ name, value }) => {
      const quoted = reserved.some(part => value.includes(part)) ? null : quoteDotenvValue(value);
      return { name, line: quoted === null ? null : `${name}=${quoted}` };
    });
    const unusable = lines.filter(({ line }) => line === null).map(({ name }) => name);
    if (unusable.length) return { ...stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED, detail: withNext(`${label} would change the value of ${unusable.join(', ')}, so nothing was written`, ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED, config) }), ...skipped };
    const next = mergeValueLines(current.text, lines.flatMap(({ name, line }) => line === null ? [] : [{ name, line }]), prepared.merge);
    if (next === null) return { ...stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_CHECK_FAILED, detail: `${editedByHand}. ${restoreBlock}` }), ...skipped };
    const misread = mismatchedDeliveredValues(next, prepared.deliver);
    if (misread.length) return { ...stop([], { label: 'variables', status: 'fail', code: ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED, detail: withNext(`these wouldn't read back as written, so nothing was written: ${misread.join(', ')}`, ERROR_CODES.DEPLOY_VALUE_UNSUPPORTED, config) }), ...skipped };

    const saved = await saveText(at, text, current, next);
    if (!saved.ok) return { ...stop([], { label: 'variables', status: 'fail', code: saved.failure.code,
      detail: saved.failure.uncertain ? `${describe(saved.failure)}. The variables may have changed. Check them in ${label}, then run this again` : withNext(describe(saved.failure), saved.failure.code, config) }), ...skipped };
    const steps: readonly DeployStep[] = [{ label: 'variables', status: 'ok', detail: `${prepared.deliver.length} written` }];
    // The text can hold variables that Capy didn't write, and a build can print those too.
    const finished = await finish(at, steps, ctx, [...Object.values(ctx.env), ...Object.values(parseDotenv(next))]);
    return { ...finished, epilogue: [finished.epilogue, `  To undo this delivery:  capy deploy targets-remove ${config.name}`].filter(present).join('\n\n'), ...skipped };
  };

  const deploy = async (config: TargetConfig, ctx: DeployContext): Promise<DeployResult> => {
    const at = await ready(config, ctx);
    if (!at.ok) return stop([], { label, status: 'fail', code: at.code, detail: [at.reason, at.hint].filter(present).join('. ') });
    const { text, records } = at.place;
    return text ? deployText(config, ctx, at, text) : deployRecords(config, ctx, at, records!);
  };

  const preflight: DeployAdapter['preflight'] = async (config, ctx): Promise<PreflightResult> => {
    if (config.vars.length === 0) return { ok: false, code: ERROR_CODES.DEPLOY_REMOVES_ALL_VARS, reason: 'this target has no variables to deliver', hint: `Run \`capy deploy --edit ${config.name}\` and select at least one.` };
    const at = await ready(config, ctx);
    if (!at.ok) return at;
    const looked = await look(at, config.mode === 'ci' ? { base: config.gitBaseBranch, lock: ctx.keepLockPath ?? repoRelPath(ctx.cwd, 'keep.lock') } : null);
    return looked.ok ? { ok: true, ...(looked.warnings.length ? { warnings: looked.warnings } : {}) } : looked;
  };

  const onRemove = async (config: TargetConfig, ctx: RemoveOfferContext): Promise<RemoveOfferResult> => {
    const left = (code: string, why: string): RemoveOfferResult => ({ ok: false, code, detail: `The ${label} variables were left as they are: ${why}.`,
      manualHint: `To do it by hand, open the variables in ${label} and delete the part between the two capy:managed lines.` });
    const at = await ready(config, ctx);
    if (!at.ok) return left(at.code, [at.reason, at.hint].filter(present).join('. '));
    const { text: kept } = at.place;
    if (!kept) return left('not_supported', 'Capy only removes variables from a text it shares');
    const read = await settle(readText(at, kept));
    if (!read.ok) return left(read.failure.code, withNext(describe(read.failure), read.failure.code, config));
    const { text } = read.value;
    const split = splitManagedBlock(text);
    const without = removeManagedValuesBlock(text);
    if ('code' in split || !without.ok) return left(ERROR_CODES.DEPLOY_CHECK_FAILED, "Capy's part was edited by hand");
    if (!split.hadBlock && !hasCommentedLines(text)) return { ok: true, code: 'nothing_to_remove', detail: `Capy has nothing to remove in ${label}.` };
    if (!ctx.interactive) return left('non_interactive', 'Capy asks before it removes them, and nobody can answer here');
    const deploysAgain = !ctx.noDeploy && at.place.release !== undefined;
    if (!await ctx.confirm(`Also remove the variables Capy put in ${label} for "${config.name}"${deploysAgain ? ', and deploy it again' : ''}?`)) return left('declined', 'you chose to keep them');
    // The same checks as a delivery, since this writes the whole text too.
    const looked = await look(at, null);
    if (!looked.ok) return left(looked.code, [looked.reason, looked.hint].filter(present).join('. '));
    if (looked.current!.text !== text) return left('changed', 'they changed in the meantime');
    const saved = await saveText(at, kept, looked.current!, without.env);
    if (!saved.ok) return { ...left(saved.failure.code, describe(saved.failure)), ...(saved.failure.uncertain ? { detail: `${describe(saved.failure)}. Check the variables in ${label}.` } : {}) };
    if (ctx.noDeploy || !at.place.release) return { ok: true, code: 'stripped', detail: `Removed Capy's variables from ${label}. They stay in use until the next deployment.` };
    const step = releaseStep(await startRelease(at, at.place.release), config);
    return { ok: step.status !== 'fail', code: step.status === 'fail' ? step.code! : 'stripped', detail: `Removed Capy's variables from ${label}. Deployment: ${step.detail}.` };
  };

  const start = placeFor(out, options);
  return {
    id,
    label,
    description: `Delivers values to ${label}`,
    varKind: 'runtime',
    // Without this, only the variables that aren't public start out ticked.
    ...(out.ticked === Ticked.NotPublic ? {} : { presumeVars: ({ buildTime, runtime }: Classification) => [...buildTime, ...runtime].toSorted() }),
    defaultMode: 'ci',
    ...(start?.release ? {} : { ciOnly: true }),
    needsDeployToken: false,
    takesSavedKey: true,
    readsLiveValues: start?.text !== undefined,
    requires: { binaries: [] },
    detect: async () => ({}),
    resolveAccess: async (_, target, ctx) => addressProblem(target.options) === null ? { resolvedOutKey: await findKey(target.options, ctx) } : {},
    deliveryRef: at => {
      const place = placeFor(out, at);
      return place ? filled(place.ref, optionsFill(at)) as Record<string, string> : undefined;
    },
    preflight,
    deploy,
    // Records carry no mark that says Capy made them, so there is nothing Capy can safely offer to remove.
    ...(start?.records ? { confirmSensitive: (names: readonly string[]) => askToReplaceHidden(label, names) } : { onRemove }),
  };
}
