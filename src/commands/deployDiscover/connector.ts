/** `capy deploy <provider> --discover` through the provider's published connector. Knows no provider. Names and ids only. */
import { posix } from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import { outsideText, RESERVED_RUNTIME_NAMES, splitManagedBlock } from '../../deploy/envBlock';
import { connectorAdapter, placeFor, type OutDeps } from '../../deploy/outAdapter';
import { findAll, optionsOf, shownOf, type Trail } from '../../deploy/outFind';
import { fieldAt, optionsFill, OutFailure, OutIssue, outSender, ownAddressProblem, type OutSend } from '../../deploy/outSend';
import type { KeyConnector, Out, OutFind, OutPlace, TextDelivery } from '../../flow/connector';
import { CapyError, ERROR_CODES } from '../../types/index';
import { GITHUB_HOST } from '../secretsSet';
import { discoveryGithubFacts, done, finishPlan, loadCapySide, readPlan, refuse, stop, type CapyReads, type CommonIo, type DeployDiscoverOpts, type DeployDiscoverResult, type Step } from './command';
import { buildDeployDiscovery, chooseCapyBranch, type Notice } from './discovery';
import { targetBaseName } from './evaluate';
import { configuredTargetOf, conflictingTargetOf, relPathOf, uniqueSorted, type ConnectorServiceFacts, type ServiceFacts, type TargetIds } from './facts';
import type { KindOverrides } from './kind';
import { planIdOf } from './plan';
import { PLAN_SCHEMA_REF } from './schema';

type Delivering = KeyConnector & Readonly<{ out: Out }>;
type Listed = OutPlace & Readonly<{ find: OutFind; text: TextDelivery }>;
const isListed = (place: OutPlace): place is Listed => place.find !== undefined && place.text !== undefined;
/** Discovery has to see every kind of place, or it would call the rest missing. */
export const canDiscover = ({ out }: Delivering): boolean => out.places.every(isListed);

/** The organization's saved values. Opening them needs an admin: a failure carries a code. */
export type AddressStore = Readonly<{ get: (name: string) => string | null; set: (name: string, value: string) => Promise<void> }>;
export interface ConnectorDiscoverIo extends CommonIo {
  readonly openStore: (orgId: string) => Promise<AddressStore>;
  /** The address of a target of this kind already saved in this folder. */
  readonly savedAddress: (kind: string, option: string) => string | undefined;
  readonly deps?: Pick<OutDeps, 'fetch' | 'savedKey' | 'sleep'>;
}

const codeOf = (error: unknown): string => { if (error instanceof CapyError) return error.code; throw error; };

type Address = Readonly<{ options: Readonly<Record<string, string>>; value: string; extras: Readonly<Record<string, unknown>>; notices: readonly Notice[] }>;
/** `--base-url`, else the one the organization saved, else the one of a target in this folder. A first one is saved, as when a person sets up a target. */
async function findAddress({ id, label, out }: Delivering, opts: DeployDiscoverOpts, io: ConnectorDiscoverIo, orgId: string): Promise<Step<Address>> {
  const { address } = out;
  if (typeof address === 'string') return done({ options: {}, value: address, extras: {}, notices: [] });
  const store = await io.openStore(orgId).then(value => ({ value }), (error: unknown) => ({ code: codeOf(error) }));
  const saved = 'value' in store ? store.value.get(address.saved) : null;
  const flag = opts.baseUrl?.trim();
  const raw = flag || saved || io.savedAddress(id, address.option);
  if (!raw) {
    return stop({ ...refuse(ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING, `Capy doesn't know your ${label} address. Pass --base-url <url>.`, // COPY-FLAG
      { unanswered: [{ id: 'base_url', flag: '--base-url', hint: out.asks[address.option] }] }), exitCode: 3 });
  }
  const problem = ownAddressProblem(raw);
  if (problem !== null) return stop(refuse(ERROR_CODES.INVALID_FORMAT, `The ${label} address ${problem}.`)); // COPY-FLAG
  const plain = (url: string): string => url.trim().replace(/\/+$/, '');
  const value = plain(raw);
  const found = { options: { [address.option]: value }, value };
  const said = (notices: readonly Notice[], extras: Address['extras'] = {}): Step<Address> => done({ ...found, extras: { ...extras, ...(notices.length ? { notices } : {}) }, notices });
  if (!flag) return said([]);
  if (saved) return said(plain(saved) === value ? [] : [{ code: 'BASE_URL_DIFFERS_FROM_STORED', detail: plain(saved) }]);
  if (!('value' in store)) return said([{ code: 'BASE_URL_NOT_SAVED', detail: store.code }]);
  if (opts.dryRun === true) return said([{ code: 'BASE_URL_NOT_SAVED', detail: 'DRY_RUN' }]);
  return store.value.set(address.saved, value).then(
    () => said([], { saved: { base_url: true } }),
    (error: unknown) => said([{ code: 'BASE_URL_NOT_SAVED', detail: codeOf(error) }]));
}

/** The names in a provider's text, without Capy's own part. The values are dropped here. */
async function namesIn({ read, field }: TextDelivery, options: Readonly<Record<string, string>>, send: OutSend): Promise<readonly string[]> {
  const text = fieldAt(await send(read, optionsFill(options)), field);
  if (text !== null && typeof text !== 'string') throw new OutFailure(OutIssue.BadReply);
  const split = splitManagedBlock(text);
  return 'code' in split ? [] : uniqueSorted(Object.keys(parseDotenv(outsideText(split))).filter(name => !RESERVED_RUNTIME_NAMES.includes(name)));
}

const idsOf = (connector: Delivering): TargetIds => ({
  kind: connector.id,
  of: options => placeFor(connector.out, options) ? Object.values(connectorAdapter(connector, options).deliveryRef!(options)!).join(':') : null,
});

async function factsOf({ find, text }: Listed, trail: Trail, ids: TargetIds, address: Address['options'], send: OutSend): Promise<ConnectorServiceFacts> {
  const shown = shownOf(find, trail);
  const options = { ...address, ...optionsOf(find, trail) };
  const id = ids.of(options);
  if (!id) throw new OutFailure(OutIssue.BadReply);
  const repo = shown.owner && shown.repo ? { host: GITHUB_HOST, owner: shown.owner, name: shown.repo } : null;
  return {
    service_id: id, kind: 'connector', name: shown.name ?? id, environment: shown.environment ?? '',
    ...(shown.account && { account: shown.account }), ...(shown.project && { project: shown.project }),
    repo, branch: repo && shown.branch ? shown.branch : null,
    path: repo && relPathOf(posix.join(shown.folder ?? '.', posix.dirname(shown.file ?? '.'))),
    env_var_names: await namesIn(text, options, send), options,
  };
}

/** Every place the key can see. One at a time, because providers limit how fast a key may ask. */
async function loadServices(connector: Delivering, address: Address, { approved, key: keyLabel }: Readonly<{ approved: boolean; key?: string }>, io: ConnectorDiscoverIo, orgId: string): Promise<Step<readonly ConnectorServiceFacts[]>> {
  const { out, label, id } = connector;
  const adapter = connectorAdapter(connector, address.options, { ...io.deps, env: io.env, approved, keyOpensList: true });
  const key = (await adapter.resolveAccess!(adapter, { name: '', kind: id, branch: '', vars: [], mode: 'ci', options: address.options }, { orgId, devMode: io.devMode, interactive: false, ...(keyLabel !== undefined && { keyLabel }) })).resolvedOutKey;
  if (!key) return stop(refuse(ERROR_CODES.DEPLOY_TARGET_INCOMPLETE, `The ${label} address can't be used.`)); // COPY-FLAG
  if (!key.ok) return stop(refuse(key.code, `${key.reason}.`, { hint: key.code === ERROR_CODES.SAVED_KEY_CHOICE_REQUIRED || key.code === ERROR_CODES.SAVED_KEY_NOT_FOUND ? 'Add --key <label> with one of the saved labels.' : `Save a key with \`capy system set ${out.key.saved}\`.` })); // COPY-FLAG
  const send = outSender(out, address.options, key.key, { ...(io.deps?.fetch && { fetch: io.deps.fetch }), sleep: io.deps?.sleep ?? (ms => new Promise(next => setTimeout(next, ms))) });
  io.progress(`Reading ${label}…`); // COPY-FLAG
  try {
    const ids = idsOf(connector);
    const all = await out.places.filter(isListed).reduce<Promise<readonly ConnectorServiceFacts[]>>(async (before, place) => {
      const found = await before;
      return (await findAll(place.find, send)).reduce<Promise<readonly ConnectorServiceFacts[]>>(
        async (sofar, trail) => [...await sofar, await factsOf(place, trail, ids, address.options, send)], Promise.resolve(found));
    }, Promise.resolve([]));
    return done(all);
  } catch (error) {
    if (error instanceof OutFailure) return stop(refuse(error.code, `Capy couldn't list what is in ${label} (${error.message}).`)); // COPY-FLAG
    throw error;
  }
}

const optionsIn = (service: ServiceFacts): Readonly<Record<string, string>> => 'options' in service ? service.options : {};
const placeName = (service: ServiceFacts): string => [service.environment, service.name].filter(part => part !== '').join(' / ');

/** What the shared discovery needs to know about this connector. */
export function connectorKind(connector: Delivering): KindOverrides {
  const { id, label } = connector;
  return {
    command: `capy deploy ${id} --discover`,
    schemaRef: PLAN_SCHEMA_REF,
    planDomain: `capy:deploy-${id}:plan:v1`,
    ids: idsOf(connector),
    chooseCapyBranch: (service, defaultBranch, branches) => chooseCapyBranch(service.branch, defaultBranch, service.environment, branches),
    configured: (targets, service, branch) => configuredTargetOf(id, targets, service.service_id, branch),
    conflicting: (targets, service, branch) => conflictingTargetOf(id, targets, service.service_id, branch),
    duplicateKey: entry => [entry.project_id, entry.branch].join('\u0000'),
    proposalTarget: (service, branch, gitBaseBranch, vars) => ({ kind: id, ...optionsIn(service), branch, gitBaseBranch, mode: 'ci', vars }),
    baseName: entry => targetBaseName(entry.branch, id),
    targetFor: ({ name, entry, service, knownVars }) => ({
      name, kind: id, branch: entry.branch, vars: [...uniqueSorted(entry.vars)], knownVars: [...knownVars],
      options: { ...optionsIn(service) }, mode: 'ci', gitBaseBranch: entry.git_branch,
    }),
    // COPY-FLAG: new user-facing strings, minimal and neutral.
    summaryLine: ({ project_name, service, entry }) => `${project_name} · ${entry.branch} → ${label} ${placeName(service)} (${entry.git_branch}), ${entry.vars.length} vars`,
    pr: {
      title: `chore(capy): add ${label} deploy targets`,
      intro: `Adds ${label} deploy targets to \`.capy/deploy.json\`.`,
      line: ({ target, path, service }) => `- \`${target.name}\` in \`${path}\`: Capy branch \`${target.branch}\`, ${label} \`${service.service_id}\`, git branch \`${target.gitBaseBranch ?? ''}\``,
    },
  };
}

/** Runs the command and returns what it prints. Never prints, never exits, never prompts. */
export async function runConnectorDiscover(connector: Delivering, opts: DeployDiscoverOpts, io: ConnectorDiscoverIo): Promise<DeployDiscoverResult> {
  if (opts.confirm !== undefined && opts.plan === undefined) return refuse(ERROR_CODES.PLAN_REQUIRED, '--confirm needs --plan <file>.'); // COPY-FLAG
  const parsed = opts.plan === undefined ? null : readPlan(opts, io);
  if (parsed && !parsed.ok) return parsed.result;
  const ctx = await io.context();
  if (!ctx.ok) return refuse(ctx.code, ctx.message);
  const address = await findAddress(connector, opts, io, ctx.orgId);
  if (!address.ok) return address.result;
  const kind = connectorKind(connector);
  const planId = parsed && planIdOf(parsed.value.plan, address.value.value, kind.planDomain);
  // A plan that moved since it was confirmed: nothing more is looked up, nothing is done.
  if (parsed && opts.confirm !== undefined && opts.dryRun !== true && opts.confirm !== planId) {
    return refuse(ERROR_CODES.PLAN_CHANGED, 'The plan is not the one that was confirmed. Nothing was changed.', { plan_id: planId, plan: parsed.value.plan }); // COPY-FLAG
  }
  const services = await loadServices(connector, address.value, { approved: Boolean(opts.baseUrl?.trim()), key: opts.key }, io, ctx.orgId);
  if (!services.ok) return services.result;
  const capy = await loadCapySide(io, ctx.client as CapyReads, ctx.orgId);
  if (!capy.ok) return capy.result;
  const world = { orgId: ctx.orgId, services: services.value, ...capy.value };
  const { value: scope, extras, notices } = address.value;
  if (parsed) return finishPlan({ opts, io, parsed: parsed.value, planId: planId!, world, scope, extras, kind });
  const github = await discoveryGithubFacts(io, world, kind.ids);
  const found = buildDeployDiscovery({ baseUrl: scope, ...world, defaultBranches: github.defaultBranches, existingTargets: github.existingTargets, notices: [...notices, ...github.notices] }, kind);
  return { exitCode: 0, body: { ok: true, ...extras, ...found } };
}
