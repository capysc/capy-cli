/** `capy connect <provider>` for a provider whose published connector describes the import. It only reads there. Knows no provider. */
import { posix } from 'node:path';
import inquirer from 'inquirer';
import { listTargets } from '../../deploy/config';
import type { TargetConfig } from '../../deploy/adapter';
import { classifyImportCandidates } from '../../deploy/importConflicts';
import { connectorAdapter, placeFor, type OutDeps, type OutKey } from '../../deploy/outAdapter';
import { settleAddress, type AddressStore } from '../../deploy/outAddress';
import { findAll, optionsOf, shownOf, type Trail } from '../../deploy/outFind';
import { canImport, environmentStep, idOption, locate, placeStep, readValues, recordedFields, StepOpen, TextNote, type ImportPlace, type ValuesRead } from '../../deploy/outImport';
import { chooseRow, namesOf } from '../../deploy/outPick';
import { fieldAt, OutFailure, OutIssue, outSender, ownAddressProblem, present, type OutSend } from '../../deploy/outSend';
import type { KeyConnector, Out } from '../../flow/connector';
import { CapyError, ERROR_CODES, type ConnectorMetadata } from '../../types/index';
import { isInteractive } from '../../ui/interactive';
import { confirmFromTerminalMessage, formElicitation, needsHumanChoice, needsHumanYes, rerunAdding, SHELL_SAFE_PATTERN, shellWord, typedWords } from '../agentConfirm';
import { normalizeRelativeDir, type DiscoveryContext, type DiscoveryOutcome, type FoundService } from './discoveryPlan';
import { discoveryReporter } from './discoveryReport';
import { DiscoveryStop, runDiscovery, type DiscoverySource } from './discoveryRun';
import { computeOverwritePlan, defaultConfirm, type OverwritePlan } from './discoverySteps';
import type { ConnectFailure, ConnectOpts, ConnectorModule, ImportedVarEntry, ImportKept, ImportOutcome, ImportPlaceholder, ImportSkip, ImportWarning } from './registry';
import { fingerprint, type ResolvedContext } from './shared';

type Importer = KeyConnector & Readonly<{ out: Out }>;
export type ImportDeps = Pick<OutDeps, 'fetch' | 'sleep' | 'env' | 'savedKey' | 'checkAddress'> & Readonly<{
  now?: () => Date;
  targets?: () => readonly TargetConfig[];
  openStore?: (orgId: string, devMode: boolean) => Promise<AddressStore>;
  /** Asks a person for a new key and saves it over the old one. */
  replaceKey?: (name: string, opts: Readonly<{ orgId: string; interactive: boolean; devMode?: boolean; helpBaseUrl?: string }>) => Promise<string | null>;
  confirm?: (message: string, defaultValue: boolean) => Promise<boolean>;
  cwd?: string;
  /** Bare `capy` in one folder that `--discover` found. */
  syncFolder?: DiscoverySource['syncFolder'];
}>;

/** Why an import stopped. A person sees it after the connector's id. Nothing reads that code back. */
const Stop = {
  SettingsMissing: 'SETTINGS_MISSING', TargetAmbiguous: 'TARGET_AMBIGUOUS', SourceAmbiguous: 'SOURCE_AMBIGUOUS', UrlInvalid: 'URL_INVALID',
  ConfirmationRequired: DiscoveryStop.ConfirmationRequired, EnvironmentNotApplicable: 'ENVIRONMENT_NOT_APPLICABLE',
  TokenMissing: 'TOKEN_MISSING', OtherKeyOnly: 'CONNECTOR_KEY_MISSING', AuthFailed: 'AUTH_FAILED',
  RateLimited: 'RATE_LIMITED', ApiError: 'API_ERROR', ListIncomplete: 'LIST_INCOMPLETE',
} as const;
const upper = (name: string): string => name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();

/** Options `capy connect` has of its own. Any other name goes through `--place name=value`. */
const OWN_FLAGS: readonly string[] = ['application', 'compose', 'project', 'team'];
/** Everything the command line names at the provider. A `--place` without a value keeps its name, so it is refused and not ignored. */
export const placesNamed = (options: Readonly<Record<string, unknown>>): Readonly<Record<string, string>> => Object.fromEntries([
  ...OWN_FLAGS.flatMap(name => typeof options[name] === 'string' ? [[name, options[name]] as const] : []),
  ...(options.place as readonly string[] | undefined ?? []).map(pair => {
    const at = pair.indexOf('=');
    return at < 0 ? [pair, ''] as const : [pair.slice(0, at), pair.slice(at + 1)] as const;
  }),
]);
const flagName = (flag: string): string => OWN_FLAGS.includes(flag) ? `--${flag}` : `--place ${flag}`;
const flagWords = (flag: string, value: string): string => OWN_FLAGS.includes(flag) ? `--${flag} ${value}` : `--place ${flag}=${value}`;

type Refused = ConnectFailure;
type Asked = Readonly<{ ok: true; place: ImportPlace; named: Readonly<Record<string, string>>; options: Readonly<Record<string, string>>; tokenEnv?: string; approved: boolean; typed: boolean }>;
/** What it takes to find the key and to say what went wrong. `place` is missing while everything is being listed. */
type At = Pick<Asked, 'options' | 'tokenEnv' | 'approved'> & Readonly<{ place?: ImportPlace; named?: Asked['named'] }>;
type Settings = Readonly<{ address: string; approved: boolean; typed: boolean }>;
const answer = async (question: Readonly<Record<string, unknown>>): Promise<unknown> =>
  (await inquirer.prompt([{ ...question, name: 'answer' }] as never) as Readonly<{ answer: unknown }>).answer;

/** What the connector's import does. Null when it describes none. */
export function publishedImport(connector: Importer, deps: ImportDeps = {}): ConnectorModule | null {
  const { out, label, id } = connector;
  const places = out.places.filter(canImport);
  if (places.length === 0) return null;
  const command = `capy connect ${id}`;
  const codeOf = (stop: string): string => `${upper(id)}_${stop}`;
  const now = deps.now ?? (() => new Date());
  const cwd = deps.cwd ?? process.cwd();
  const confirm = deps.confirm ?? defaultConfirm;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const openStore = deps.openStore ?? (async (orgId: string, devMode: boolean) => (await import('../../system/systemStore')).openSystemStore({ orgId, devMode }));
  const own = typeof out.address === 'string' ? null : out.address;

  const flagsOf = ({ imports }: ImportPlace): readonly string[] => Object.keys(imports.flags);
  const placeFlag = (place: ImportPlace): string => flagsOf(place).find(flag => place.imports.flags[flag] === placeStep(place).as)!;
  // COPY-FLAG: minimal neutral wording, here and below.
  const refuse = (stop: string, message: string, more: Partial<ConnectFailure> = {}): Refused => ({ ...more, ok: false, code: codeOf(stop), message });

  const settingsMissing = (opts: ConnectOpts, needs: Readonly<{ address: boolean; place: boolean }>): Refused => {
    const flags = places.map(placeFlag);
    const several = needs.place && flags.length > 1;
    const fields = [
      ...(needs.address ? [{ name: 'base_url', type: 'string' as const, pattern: '^https?://[A-Za-z0-9._:/@%+=,-]+$', question: `${label} address:` }] : []),
      ...(several ? [{ name: 'source', type: 'string' as const, pattern: SHELL_SAFE_PATTERN, question: `What to import from in ${label}:`, options: flags.map(flag => ({ value: flag, label: flag })) }] : []),
      ...(needs.place ? [{ name: 'service_id', type: 'string' as const, pattern: SHELL_SAFE_PATTERN, question: `Its ID in ${label}:` }] : []),
    ];
    const placeWords = several ? '--place <source>=<service_id>' : flagWords(flags[0], '<service_id>');
    // Only a place is missing, and there is one kind of it: that has a code of its own.
    return refuse(own === null && !several ? `${upper(flags[0])}_REQUIRED` : Stop.SettingsMissing, `Capy doesn't know what to import from ${label}. ${needsHumanChoice(command)}`, {
      unanswered: [
        ...(needs.address ? [{ id: 'base_url', flag: '--base-url', hint: `the address of your ${label}` }] : []),
        ...(needs.place ? [{ id: 'service', flag: flagName(flags[0]), ...(flags[1] !== undefined && { alternative: flagName(flags[1]) }), hint: `its ID in ${label}` }] : []),
      ],
      elicitation: formElicitation({ question: fields[0].question, rows: [[label, 'to choose']], details: {}, fields,
        rerun: rerunAdding(!!opts.devMode, [...(needs.address ? ['--base-url <base_url>'] : []), ...(needs.place ? [placeWords] : [])].join(' ')) }),
    });
  };

  // ── Which place, and where ──────────────────────────────────────────────

  type Saved = Readonly<{ target: TargetConfig; place: ImportPlace; id: string }>;
  /** The saved targets that name a place an import can read. */
  const savedPlaces = (): readonly Saved[] => (deps.targets?.() ?? listTargets(cwd)).filter(({ kind }) => kind === id).flatMap(target => {
    const place = placeFor(out, target.options);
    const name = place && canImport(place) ? idOption(place) : undefined;
    return place && canImport(place) && name && present(target.options[name]) ? [{ target, place, id: String(target.options[name]) }] : [];
  });

  const pickSaved = async (saved: readonly Saved[], opts: ConnectOpts, promptable: boolean): Promise<Saved | Refused | undefined> => {
    if (saved.length < 2) return saved[0];
    const question = `Which ${label} deploy target:`;
    if (promptable) return saved[Number(await answer({ type: 'list', message: question, choices: saved.map(({ target }, value) => ({ name: target.name, value })) }))];
    const safe = new RegExp(SHELL_SAFE_PATTERN);
    const options = saved.flatMap(({ target, place, id: value }) => {
      const at = own ? String(target.options[own.option]) : null;
      return !safe.test(value) || (at !== null && !safe.test(at)) ? []
        : [{ value: [...(at !== null && !opts.baseUrl ? [`--base-url ${at}`] : []), flagWords(placeFlag(place), value)].join(' '), label: target.name }];
    });
    const names = saved.map(({ target }) => target.name).join(', ');
    return refuse(Stop.TargetAmbiguous, `Several ${label} deploy targets are configured (${names}). ${needsHumanChoice(command)}`, options.length === 0 ? {} : {
      elicitation: formElicitation({ question, rows: [[`${label} deploy targets`, names]], details: { targets: options.map(option => option.label) },
        fields: [{ name: 'target', type: 'string', pattern: '^--[a-z-]+ [A-Za-z0-9._:/@%+=,-]+( --[a-z-]+ [A-Za-z0-9._:/@%+=,-]+)*$', question, options }], rerun: rerunAdding(!!opts.devMode, '<target>') }),
    });
  };

  /** The organization's own server: the flag, else the target's, else the saved one, else what a person types. */
  const findAddress = async ({ option, saved: savedName }: NonNullable<typeof own>, ctx: ResolvedContext, opts: ConnectOpts, target: TargetConfig | undefined, placeKnown: boolean, promptable: boolean): Promise<Settings | Refused> => {
    const checked = (raw: unknown, from: string, how: Omit<Settings, 'address'>): Settings | Refused => {
      const problem = ownAddressProblem(raw);
      return problem === null ? { address: String(raw).trim().replace(/\/+$/, ''), ...how } : refuse(Stop.UrlInvalid, `${from} isn't a ${label} address Capy can use: ${problem}.`);
    };
    const untouched = { approved: false, typed: false };
    if (opts.baseUrl?.trim()) return checked(opts.baseUrl, '--base-url', { approved: true, typed: false });
    if (target) return checked(target.options[option], `The address in target ${target.name}`, untouched);
    const saved = await openStore(ctx.orgId, !!opts.devMode).then(store => store.get(savedName)).catch((error: unknown) => {
      // Someone who may not read the saved address can still give one.
      if (error instanceof CapyError) return null;
      throw error;
    });
    if (saved !== null) return checked(saved, savedName, untouched);
    if (!promptable) return settingsMissing(opts, { address: true, place: !placeKnown });
    return checked(await answer({ type: 'input', message: `${out.asks[option]}:`, validate: (typed: string) => ownAddressProblem(typed) ?? true }), 'That', { approved: true, typed: true });
  };

  const settle = async (ctx: ResolvedContext, opts: ConnectOpts, promptable: boolean): Promise<Asked | Refused> => {
    const flags = Object.entries(opts.named ?? {}).map(([flag, value]) => [flag, value.trim()] as const);
    const stranger = flags.find(([flag]) => !places.some(place => flagsOf(place).includes(flag)));
    if (stranger) return { ok: false, code: ERROR_CODES.CONNECTOR_OPTION_NOT_APPLICABLE, message: `${flagName(stranger[0])} does not apply to ${id}.` };
    const empty = flags.find(([, value]) => value === '');
    if (empty) return refuse(Stop.SettingsMissing, `${flagName(empty[0])} needs a value.`);
    const fits = places.filter(place => flags.every(([flag]) => flagsOf(place).includes(flag)));
    if (fits.length === 0) return refuse(Stop.SourceAmbiguous, `${flags.map(([flag]) => flagName(flag)).join(' and ')} are mutually exclusive. Pass exactly one.`);
    const environment = opts.environment?.trim();
    if (environment && !fits.some(place => environmentStep(place) !== undefined)) return refuse(Stop.EnvironmentNotApplicable, '--environment only applies under --discover.');

    // Only where the organization has its own server does a saved target say more than a flag would.
    const picked = own && flags.length === 0 ? await pickSaved(savedPlaces(), opts, promptable) : undefined;
    if (picked && 'ok' in picked) return picked;
    const known = picked !== undefined || flags.some(([flag]) => fits.some(place => placeFlag(place) === flag));
    const at = own ? await findAddress(own, ctx, opts, picked?.target, known, promptable) : { address: '', approved: false, typed: false };
    if ('ok' in at) return at;
    if (!known && !promptable) return settingsMissing(opts, { address: false, place: true });

    const place = picked?.place ?? (fits.length === 1 ? fits[0]
      : fits[Number(await answer({ type: 'list', message: `What to import from in ${label}:`, choices: fits.map((fit, value) => ({ name: placeFlag(fit), value })) }))]);
    const typed = known ? '' : String(await answer({ type: 'input', message: `Its ID in ${label}, or press Enter to choose from a list:` })).trim();
    const step = environmentStep(place);
    const tokenEnv = opts.tokenEnv?.trim() || (typeof picked?.target.options.tokenEnv === 'string' ? picked.target.options.tokenEnv : undefined);
    return {
      ok: true, place, approved: at.approved, typed: at.typed, ...(tokenEnv && { tokenEnv }), options: own ? { [own.option]: at.address } : {},
      named: {
        ...Object.fromEntries(flags.map(([flag, value]) => [place.imports.flags[flag], value])),
        ...(picked && { [placeStep(place).as]: picked.id }), ...(typed && { [placeStep(place).as]: typed }), ...(environment && step && { [step]: environment }),
      },
    };
  };

  // ── The key ─────────────────────────────────────────────────────────────

  const keyHelp = ({ options }: At): Pick<ConnectFailure, 'link' | 'remedy'> => {
    const url = own && out.key.page.startsWith('/') ? options[own.option] + out.key.page : out.key.page;
    return { link: { label: `${label} keys`, url }, remedy: `Make a ${label} key at ${url}\nSave it with \`capy system set ${out.key.shared}\`` };
  };
  /** Found the way a delivery finds it, except that an import looks for the shared key first and borrows the other. */
  const findKey = async (ctx: Pick<ResolvedContext, 'orgId'>, asked: At, opts: ConnectOpts, promptable: boolean): Promise<OutKey> => {
    const reading = { ...connector, out: { ...out, key: { ...out.key, saved: out.key.shared, shared: out.key.saved } } };
    const savedKey: NonNullable<OutDeps['savedKey']> = async (name, shared, how) =>
      (deps.savedKey ?? (await import('../../system/systemStore')).getDirectionalConnectorSecret)(name, shared, { ...how, missingWithFallbackCode: codeOf(Stop.OtherKeyOnly) });
    const options = { ...asked.options, ...(asked.tokenEnv && { tokenEnv: asked.tokenEnv }) };
    const adapter = connectorAdapter(reading, options, { savedKey, approved: asked.approved, asksWhichKey: promptable, keyOpensList: true, ...(deps.env && { env: deps.env }), ...(deps.checkAddress && { checkAddress: deps.checkAddress }) });
    const target: TargetConfig = { name: '', kind: id, branch: '', vars: [], mode: 'ci', options };
    return (await adapter.resolveAccess!(adapter, target, { orgId: ctx.orgId, devMode: !!opts.devMode, interactive: promptable && !opts.dryRun, ...(opts.key !== undefined && { keyLabel: opts.key }) })).resolvedOutKey!;
  };

  // ── Reading ─────────────────────────────────────────────────────────────

  const failed = ({ code, status }: OutFailure, asked: At): Refused => {
    // Only what they named: until then a refusal can come from any of the lists.
    const wanted = asked.place && asked.named?.[placeStep(asked.place).as] !== undefined ? placeFlag(asked.place) : undefined;
    const heard = status === undefined ? '' : ` (HTTP ${status})`;
    // The key can be fine and still not reach this one.
    if (status === 403) {
      const help = keyHelp(asked);
      return refuse(Stop.AuthFailed, `${label} refused the key${heard}. It may be wrong, or it may not have access to ${wanted ? `this ${wanted}` : 'everything that has to be read'}.`, { ...help, remedy: `Use a key that has access to what you're importing.${wanted ? '' : `\nOr name what to import: ${places.map(place => `${command} ${flagWords(placeFlag(place), '<id>')}`).join(' or ')}`}\n${help.remedy}` });
    }
    if (status === 429) return refuse(Stop.RateLimited, `${label} asked Capy to slow down${heard}. Run this again in a few minutes.`);
    switch (code) {
      case OutIssue.KeyRejected: return refuse(Stop.AuthFailed, `${label} didn't accept the key${heard}.`, keyHelp(asked));
      case OutIssue.NotFound: return refuse(wanted ? `${upper(wanted)}_NOT_FOUND` : Stop.ApiError, `${label} has no such ${wanted ?? 'list'}${heard}.`);
      case ERROR_CODES.DEPLOY_LIST_INCOMPLETE: return refuse(Stop.ListIncomplete, `${label} didn't show every variable, so nothing was imported. Check that the key can read all of them, and that Capy's own lines there weren't edited by hand.`);
      case OutIssue.BadReply: return refuse(Stop.ApiError, `${label} answered with something Capy can't read${heard}.`);
      default: return refuse(Stop.ApiError, `${label} didn't give a clear answer${heard}. Run this again in a few minutes.`);
    }
  };
  /** A step nobody settled: what they named isn't there, or somebody has to choose. */
  const stillOpen = ({ step, trail, rows }: StepOpen, { place, named }: Asked, opts: ConnectOpts): Refused => {
    const inEnvironment = step.as === environmentStep(place);
    const flag = flagsOf(place).find(name => place.imports.flags[name] === step.as);
    const word = inEnvironment ? 'environment' : flag ?? step.as;
    if (named[step.as] !== undefined && rows.length === 0) return refuse(`${upper(word)}_NOT_FOUND`, `${label} has no such ${word}, or the key can't see it.`);
    const choices = rows.flatMap(row => {
      const names = namesOf(place.find, step, row);
      return names.length ? [{ value: shellWord(names.at(-1)!), label: names[0] }] : [];
    });
    const words = inEnvironment ? '--environment <choice>' : flag && flagWords(flag, '<choice>');
    if (!words || choices.length === 0) return refuse(`${upper(word)}_REQUIRED`, `Capy can't tell which ${word} in ${label} to import from.`);
    const question = `Which ${label} ${word}:`;
    const names = choices.map(choice => choice.label);
    const pattern = `^(${choices.map(({ value }) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
    return refuse(`${upper(word)}_REQUIRED`, `Capy can't tell which ${word} in ${label} to import from (${names.join(', ')}). ${needsHumanChoice(command)}`, {
      elicitation: formElicitation({ question, rows: [[`In ${label}`, names.join(', ')]], details: { choices: names },
        fields: [{ name: 'choice', type: 'string', pattern, question, options: choices }], rerun: rerunAdding(!!opts.devMode, words, typedWords(opts.key)) }),
    });
  };

  type Read = Readonly<{ ok: true; trail: Trail; found: ValuesRead }>;
  const read = async (ctx: ResolvedContext, asked: Asked, opts: ConnectOpts, promptable: boolean, send: OutSend): Promise<Read | Refused | OutFailure> => {
    try {
      const trail = opts.found ?? await locate(asked.place, { named: asked.named, usualEnvironment: ctx.branch, ...(promptable && { choose: chooseRow }) }, send);
      const wanted = opts.overwrite ? undefined : opts.var?.split(',').map(name => name.trim()).filter(name => name !== '');
      return { ok: true, trail, found: await readValues(asked.place, { ...asked.options, ...optionsOf(asked.place.find, trail) }, send, wanted) };
    } catch (error) {
      if (error instanceof OutFailure) return error;
      if (error instanceof StepOpen) return stillOpen(error, asked, opts);
      throw error;
    }
  };

  const keyRefused = (key: Extract<OutKey, { ok: false }>, asked: At): Refused => ({
    ok: false, code: key.code === ERROR_CODES.DEPLOY_KEY_MISSING ? codeOf(Stop.TokenMissing) : key.code, message: `${key.reason}.`,
    ...(key.code === ERROR_CODES.SAVED_KEY_CHOICE_REQUIRED || key.code === ERROR_CODES.SAVED_KEY_NOT_FOUND ? { remedy: 'Add --key <label> with one of the saved labels.' } : keyHelp(asked)),
  });

  /** Reads with the key there is. A person can give a new one when the provider doesn't accept the saved one. */
  const readWithKey = async (ctx: ResolvedContext, asked: Asked, opts: ConnectOpts, promptable: boolean): Promise<Read | Refused> => {
    const mayAsk = promptable && !opts.dryRun;
    const key = await findKey(ctx, asked, opts, promptable);
    if (!key.ok) return keyRefused(key, asked);
    const result = await read(ctx, asked, opts, promptable, outSender(out, asked.options, key.key, { sleep, ...(deps.fetch && { fetch: deps.fetch }) }));
    if (!(result instanceof OutFailure)) return result;
    const refusal = failed(result, asked);
    if (result.code !== OutIssue.KeyRejected || !key.saved || !mayAsk) return refusal;
    console.error(`\n  ${refusal.message}\n  ${refusal.remedy!.replaceAll('\n', '\n  ')}\n`);
    if (!await confirm('Save a new key now?', true)) return refusal;
    const replace = deps.replaceKey ?? (await import('../../system/systemStore')).replaceConnectorSecret;
    try {
      const saved = await replace(out.key.shared, { orgId: ctx.orgId, interactive: true, devMode: opts.devMode, ...(own && { helpBaseUrl: asked.options[own.option] }) });
      return saved ? await readWithKey(ctx, asked, opts, promptable) : refusal;
    } catch (error) {
      if (error instanceof CapyError) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
  };

  /** A typed address is saved for the organization once it has worked, unless there is one already. */
  const keepAddress = async (ctx: ResolvedContext, asked: Asked, opts: ConnectOpts): Promise<void> => {
    if (!own || !asked.typed || opts.dryRun) return;
    try {
      const store = await openStore(ctx.orgId, !!opts.devMode);
      if (store.get(own.saved) !== null) return;
      await store.set(own.saved, asked.options[own.option]);
      console.error(`  Saved the ${label} address for your organization.`);
    } catch (error) {
      if (!(error instanceof CapyError)) throw error;
      console.error(`  The ${label} address was not saved for your organization: ${error.message}`);
    }
  };

  // ── What to do with it ──────────────────────────────────────────────────

  const overwriteMessage = (plan: OverwritePlan, named: (note: TextNote) => readonly string[]): string => [
    `Overwrite local vars to match ${label} exactly?`,
    ...([['Import', plan.toImport.map(({ name }) => name)], ['Replace', plan.toReplace.map(({ name }) => name)], ['Clear', plan.toClear]] as const)
      .flatMap(([verb, names]) => names.length ? [`  ${verb} (${names.length}): ${names.join(', ')}`] : []),
    ...(named(TextNote.Dollar).length ? [`  review these: ${label} may treat \`$\` specially: ${named(TextNote.Dollar).join(', ')}`] : []),
    ...(named(TextNote.Quoted).length ? [`  review these: the value is wrapped in quotes: ${named(TextNote.Quoted).join(', ')}`] : []),
  ].join('\n');

  /** Names the provider has and Capy didn't get. One that Capy has a value for keeps it. */
  const sortLeft = ({ left, values }: ValuesRead, local: Readonly<Record<string, string>>): Readonly<{ skipped: readonly ImportSkip[]; placeholders: readonly ImportPlaceholder[]; kept: readonly ImportKept[] }> => {
    const hidden = left.filter(({ name, unreadable }) => unreadable && !values.some(value => value.name === name));
    const once = hidden.filter(({ name }, i) => hidden.findIndex(other => other.name === name) === i);
    return {
      skipped: left.filter(one => !hidden.includes(one)).map(({ name, code, limit }) => ({ ...limit, name, code })),
      placeholders: once.filter(({ name }) => !Object.hasOwn(local, name)).map(({ name, code }) => ({ name, code, provider: id })),
      kept: once.filter(({ name }) => Object.hasOwn(local, name)).map(({ name, code }) => ({ name, code: ERROR_CODES.CAPY_VALUE_KEPT, reason: code })),
    };
  };

  const importValues = async (ctx: ResolvedContext, opts: ConnectOpts): Promise<ImportOutcome> => {
    const [dryRun, promptable] = [!!opts.dryRun, isInteractive(opts.nonTty) && !opts.json];
    const asked = await settle(ctx, opts, promptable);
    if (!asked.ok) return asked;
    const result = await readWithKey(ctx, asked, opts, promptable);
    if (!result.ok) return result;
    await keepAddress(ctx, asked, opts);

    const { place } = asked;
    const { trail, found } = result;
    const step = placeStep(place);
    const placeId = String(fieldAt(trail.rows[step.as], step.id!));
    const local = ctx.localPlaintext;
    const named = (note: TextNote): readonly string[] => found.notes.filter(one => one.note === note).map(({ name }) => name);
    const at = now();
    const entryFor = ({ name, value }: Readonly<{ name: string; value: string }>): ImportedVarEntry => {
      const entry: ConnectorMetadata = {
        ...recordedFields(place, trail, found.values.find(one => one.name === name)?.record),
        provider: id, source: 'import', created_at: Math.floor(at.getTime() / 1000), fingerprint: fingerprint(value), imported_at: at.toISOString(),
      };
      return { varName: name, value, entry };
    };
    // The values stay readable at a provider that keeps them as text.
    const warn = (written: readonly ImportedVarEntry[]): readonly ImportWarning[] => [
      ...Object.values(TextNote).map(note => ({ code: codeOf(note), names: named(note) })),
      { code: codeOf('PLAINTEXT_REMAINS'), names: place.text && !dryRun ? written.map(({ varName }) => varName) : [] },
    ].filter(({ names }) => names.length > 0);
    const { skipped: notRead, placeholders, kept } = sortLeft(found, local);
    const base = { ok: true as const, source: { kind: placeFlag(place), id: placeId }, [`${placeFlag(place)}Id`]: placeId, ...(place.records && { placeholders, kept }) };

    if (opts.overwrite) {
      const plan = computeOverwritePlan(found.values, [...named(TextNote.Reference), ...found.left.map(({ name }) => name)], local);
      const changes = plan.toClear.length + plan.toReplace.length + plan.toImport.length > 0;
      if (changes && !dryRun && !opts.yes) {
        const message = overwriteMessage(plan, named);
        if (!promptable) {
          return refuse(Stop.ConfirmationRequired, needsHumanYes(`${command} --overwrite`), { elicitation: confirmFromTerminalMessage(message, !!opts.devMode, {
            import: plan.toImport.map(({ name }) => name), replace: plan.toReplace.map(({ name }) => name), clear: [...plan.toClear] }, typedWords(opts.key)) });
        }
        // A no changes nothing, so it records no names either.
        if (!await confirm(message, false)) return { ...base, placeholders: undefined, kept: undefined, imported: [], cleared: [], replacedNames: [], unchanged: plan.unchanged, skipped: [], warnings: warn([]) };
      }
      const imported = [...plan.toImport, ...plan.toReplace].map(entryFor);
      return { ...base, imported, cleared: plan.toClear, replacedNames: plan.toReplace.map(({ name }) => name), unchanged: plan.unchanged,
        unchangedEntries: found.values.filter(({ name }) => plan.unchanged.includes(name)).map(entryFor), skipped: notRead, warnings: warn(imported) };
    }

    const names = found.values.map(({ name }) => name);
    const chosen = opts.var || !promptable || dryRun || names.length === 0 ? names
      : await answer({ type: 'checkbox', message: `Which variables to import from ${label}:`, choices: names.map(name => ({ name, value: name, checked: true })) }) as readonly string[];
    const selected = found.values.filter(({ name }) => chosen.includes(name));
    const { unchanged, skipped, toImport, wouldAsk } = await classifyImportCandidates(selected, local, { dryRun, interactive: promptable, confirm, providerLabel: label });
    const imported = toImport.map(entryFor);
    return { ...base, imported, unchanged, unchangedEntries: dryRun ? [] : selected.filter(({ name }) => unchanged.includes(name)).map(entryFor),
      skipped: [...notRead, ...skipped], warnings: warn(imported), ...(dryRun && { wouldAsk }) };
  };

  // ── Everything the key can see, for the folders here ────────────────────

  /** The value belongs to the folder of the file it's built from, unless the connector says it's for the whole repository. */
  const serviceAt = (place: ImportPlace, trail: Trail): FoundService => {
    const { project, environment, name, owner, repo, branch, folder, file } = shownOf(place.find, trail);
    const step = placeStep(place);
    const serviceId = fieldAt(trail.rows[step.as], step.id!);
    if (environment === undefined || !present(serviceId)) throw new OutFailure(OutIssue.BadReply);
    return {
      projectName: project ?? '', environmentName: environment, serviceId: String(serviceId), serviceKind: placeFlag(place), serviceName: name ?? String(serviceId),
      ...(owner && repo && { owner, repository: repo }), ...(branch && { branch }),
      folder: place.imports.root ? '' : normalizeRelativeDir(posix.join(folder ?? '.', posix.dirname(file ?? '.'))),
    };
  };

  const discover = async (ctx: DiscoveryContext, opts: ConnectOpts): Promise<DiscoveryOutcome> => {
    const named = Object.entries(opts.named ?? {}).map(([flag, value]) => [flag, value.trim()] as const);
    const stranger = named.find(([flag]) => !places.some(place => placeFlag(place) === flag));
    if (stranger) return { ok: false, code: ERROR_CODES.CONNECTOR_OPTION_NOT_APPLICABLE, message: `${flagName(stranger[0])} does not apply to ${id} --discover.` };
    const at = own && await settleAddress({
      savedName: own.saved, flag: opts.baseUrl, dryRun: !!opts.dryRun, openStore: () => openStore(ctx.orgId, !!opts.devMode),
      ofTarget: () => (deps.targets?.() ?? listTargets(cwd)).flatMap(({ kind, options }) => kind === id && typeof options[own.option] === 'string' ? [options[own.option] as string] : [])[0],
    });
    if (at && 'problem' in at) return at.problem === null ? settingsMissing(opts, { address: true, place: false }) : refuse(Stop.UrlInvalid, `That isn't a ${label} address Capy can use: ${at.problem}.`);
    const tokenEnv = opts.tokenEnv?.trim();
    const asked: At = { options: own && at ? { [own.option]: at.value } : {}, approved: !!opts.baseUrl?.trim(), ...(tokenEnv && { tokenEnv }) };
    const key = await findKey(ctx, asked, opts, false);
    if (!key.ok) return keyRefused(key, asked);
    const send = outSender(out, asked.options, key.key, { sleep, ...(deps.fetch && { fetch: deps.fetch }) });
    try {
      const found = await places.reduce<Promise<readonly Readonly<{ place: ImportPlace; trail: Trail; service: FoundService }>[]>>(async (before, place) =>
        [...await before, ...(await findAll(place.find, send)).map(trail => ({ place, trail, service: serviceAt(place, trail) }))], Promise.resolve([]));
      const foundAt = ({ serviceKind, serviceId }: Pick<FoundService, 'serviceKind' | 'serviceId'>) => found.find(({ service }) => service.serviceKind === serviceKind && service.serviceId === serviceId)!;
      const outcome = await runDiscovery(ctx, opts, {
        id, label, prefix: upper(id), cwd, argv: typedWords(opts.key), importOne: importValues, services: found.map(({ service }) => service),
        count: async service => {
          const { place, trail } = foundAt(service);
          const { values, left, notes } = await readValues(place, { ...asked.options, ...optionsOf(place.find, trail) }, send);
          return { variableCount: values.length, skippedCount: left.length + notes.filter(({ note }) => note === TextNote.Reference).length };
        },
        // The address was settled above, and the key is found the same way again.
        importOpts: env => ({ named: { [env.serviceKind]: env.serviceId }, found: foundAt(env).trail, ...(at && { baseUrl: at.value }), ...(tokenEnv && { tokenEnv }), ...(opts.key !== undefined && { key: opts.key }) }),
        words: env => flagWords(env.serviceKind, env.serviceId), flags: places.map(place => flagWords(placeFlag(place), '<id>')), ...(named.length > 0 && { preferred: named[0][1] }),
        ...(deps.syncFolder && { syncFolder: deps.syncFolder }),
      });
      if (!outcome.ok || !at) return outcome;
      return { ...outcome, ...(at.saved && { saved: { base_url: true as const } }), ...(at.note && { notices: [{ ...at.note, ...('stored' in at.note && { used: at.value }) }] }) };
    } catch (error) {
      if (error instanceof OutFailure) return failed(error, asked);
      throw error;
    }
  };
  /** Discovery has to see every kind of place and match each one to a repository and an environment. */
  const canDiscover = places.length === out.places.length && places.every(({ text, find: { shows } }) => text && shows.owner && shows.repo && shows.environment);

  const onlyImports = async (): Promise<never> => { throw new CapyError(`${label} variables are imported once, so there is nothing to link or rotate here.`, ERROR_CODES.CONNECTOR_OPTION_NOT_APPLICABLE); };
  return {
    name: id, displayName: label, kind: 'import', takesSavedKey: true, description: `One-time import of variables from ${label}`,
    inputRefusals: [Stop.SettingsMissing, Stop.TargetAmbiguous, Stop.ConfirmationRequired, 'ENVIRONMENT_REQUIRED', ...places.flatMap(flagsOf).map(flag => `${upper(flag)}_REQUIRED`)].map(codeOf).concat(ERROR_CODES.SAVED_KEY_CHOICE_REQUIRED, ERROR_CODES.SAVED_KEY_NOT_FOUND),
    connect: onlyImports, rotate: onlyImports, import: importValues,
    ...(canDiscover && { discover, reportDiscovery: discoveryReporter(label, `${id}Project`) }),
  };
}
