import { guidedRoute } from '../portable/guidedEntry';
import { bindPlan, type ContractSession } from '../portable/planSession';
import { planAgent } from '../portable/planAgent';
import { routeIssue, type FlowPlan } from '../portable/flowContract';
import { SourceRestart } from '../connectors/sourceRestart';
import { ProviderFailure, UnconfirmedIssue } from '../portable/providerFailure';
import { AfterSelection, withAccessRecovery, type Checkpoint } from '../portable/recoverAccess';
import { checkDomainFields, checkedEmail, emailRule } from '../portable/domainEmail';
import { sourceRecord, requestSourceSave, type Selection } from '../portable/configuration';
import { isDeepStrictEqual } from 'node:util';
import { leasedFlow } from '../portable/leasedFlow';
import { createHash } from 'node:crypto';
import { ConversationStop, conversationUrl, openConversation } from '../conversation/engine';
import { chooseAddSource, directAdd } from './directAdd';
import { ask } from '../connectors/dashboardInput';
import {
  confirm,
  interactiveFlow,
  retrievalSteps,
  syncGoal,
  type Location,
  type Mode,
} from '../connectors/retrievalEngine';
import { FlowDeclined, resolveFlowConflicts } from '../connectors/resolveFlowConflicts';
import { retrievalFlowDetails } from '../connectors/flowListing';
import { presentFlow } from '../connectors/presentFlow';
import type { apiTool } from '../portable/apiTool';
import { localGrant, type Scope } from '../portable/localTool';
import { inlineDefinitionStep } from './inlineDefinitionStep';
import { reviewVersion } from './connectorVersionCommand';
import { sourceIdentity } from '../portable/sourceIdentity';
import type { ConversationApi } from '../conversation/api';
import { runnerCoverage } from '../portable/coverage';
import { runnerFor } from '../portable/runnerFor';
import type { Portable } from '../portable/exercise';
import { location } from './connectorLocation';
import { resolveContext, writeImportedAndSync, type ResolvedContext } from './connectors/shared';
import { variableExists, classifyPipedWrite } from './pipedWrite';
import { checkedSnapshot, failRetrieval, waitForPage, withFreshSnapshot } from './retrieveCommand';
import { realConversationDeps } from './setupConversation';

const origin = 'https://staging-api.capy.sc';
const reject = (code: string): never => {
  throw new Error(code);
};
const cancel = (): never => {
  throw new FlowDeclined();
};
const context = () =>
  resolveContext({
    apiUrl: origin,
    devMode: true,
    interactive: false,
    json: true,
    refuse: () => reject('DESTINATION_UNAVAILABLE'),
  });
type Input = Readonly<{
  contract?: FlowPlan;
  planEvents?: boolean;
  planAgentFd?: string;
  binding: Location;
  id: string;
  release: Portable;
  mode: Mode | 'configure';
  map: readonly string[];
  emailDomain?: readonly string[];
  json?: boolean;
  selection: Selection;
  inlineApproval?: string;
  pickerApproval?: string;
  alternative?: readonly string[];
  createNew?: (requestId: string) => Promise<Creation>;
  verify: () => Promise<Selection>;
  verifyCandidate?: (id: string) => Promise<Selection>;
}>;

export function mappings(mode: Mode, pairs: readonly string[]) {
  const fields = pairs.map((pair) => {
    const [field, variable, ...extra] = pair.split('=');
    if (extra.length || !field || !variable || !/^[A-Z][A-Z0-9_]{0,127}$/.test(variable))
      reject('INVALID_VARIABLES');
    return { field, variable };
  });
  if (
    !['add', 'edit'].includes(mode) ||
    !fields.length ||
    fields.length > (mode === 'edit' ? 1 : 12) ||
    new Set(fields.map((f) => f.variable)).size !== fields.length ||
    new Set(fields.map((f) => f.field)).size !== fields.length
  )
    reject('INVALID_VARIABLES');
  return fields;
}

type Creation = Omit<Input, 'selection' | 'createNew' | 'alternative' | 'inlineApproval' | 'pickerApproval'> & Readonly<{
  proposal: Parameters<typeof reviewVersion>[2];
  reload: () => Promise<Portable & Readonly<{ selection: () => Selection }>>;
}>;

// Bind this decision to the current conversation and exact proposed transfer.
// A saved version alone never counts as approval for a different Add or Edit.
function approvalKey(input: Input | Creation, flow: string) {
  const { id, binding, release, map, emailDomain, mode } = input;
  return createHash('sha256').update(JSON.stringify([
    flow, id, binding.owner, binding.organization, binding.project, binding.branch,
    mode, release.hash, release.spec.version, map, emailDomain,
  ])).digest('hex');
}

const pickerStep = { id: 'find', name: 'Choose a connector' } as const;
const pickerKey = (input: Input, flow: string) =>
  createHash('sha256').update(JSON.stringify([approvalKey(input, flow), input.selection])).digest('hex');

// Reuse the authorized plan for every handoff, even while waiting for a grant.
// The separate value source picker has already run before connector selection.
function connectorSteps(input: Input | Creation) {
  return input.contract
    ? input.contract.steps.filter(s => s.id !== 'value-source').map(({ id, title }) => ({ id, name: title }))
    : transferSteps(input.release, input.mode, input.map.length);
}

export function transferPlan(input: Input, flow: string) {
  const inline = input.inlineApproval !== undefined;
  if (inline && (input.mode === 'configure' || input.inlineApproval !== approvalKey(input, flow)))
    return reject('SCOPE_CHANGED');
  const steps = connectorSteps(input);
  const picked = input.pickerApproval !== undefined;
  if (picked && (inline || input.mode === 'configure' || !input.selection.configuration ||
      input.pickerApproval !== pickerKey(input, flow))) return reject('SCOPE_CHANGED');
  const selected = inline || picked;
  const completed = selected ? [{ ...(input.contract ? steps[0] : inline ? inlineDefinitionStep : pickerStep), status: 'succeeded' as const }] : [];
  return { selected, steps, completed, upcoming: selected ? steps.slice(1) : steps };
}

function routesFor(scope: Scope, release: Portable) {
  return runnerCoverage(release).routes.filter(route => !route.problems.length &&
    scope.fields.every(m => route.fields.includes(m.field)) &&
    !(route.method === 'api' && scope.fields.some(m => /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(m.variable))));
}

function hasAccess(scope: Scope, release: Portable) {
  try {
    const grant = localGrant(scope);
    return routesFor(scope, release).some(route => route.id === grant.access);
  } catch {
    return false;
  }
}

// A version can be approved without a provider grant. Never create a grant
// here. Record the request in local recovery so the owner can attach a
// grant to this exact action. Keep receives only the working line.
export async function waitForAccess(
  input: Input, scope: Scope, run: ReturnType<typeof leasedFlow>['flow'], deadline: number,
): Promise<void> {
  const { upcoming, completed } = transferPlan(input, run.state.id);
  if (hasAccess(scope, input.release)) return;
  const flow = interactiveFlow(run);
  const goal = { ...upcoming[0], status: 'started' } as const;
  const goals = [...completed, goal, ...upcoming.slice(1).map(step => ({ ...step, status: 'pending' as const }))];
  const scopeDigest = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  const localGoal = { ...goal, code: 'RUNNER_AUTHORIZATION_REQUIRED', result: { scopeDigest } };
  await flow.send('turn', { v: 1, turn: { kind: 'goal', goal, goals } },
    state => ({ ...state, goals: [localGoal] }));
  // A supervising launcher can attach a separate grant for this exact selection.
  // Neither the page answer nor the request notification authorizes a provider.
  if (input.json && process.env.CAPY_STAGING_GRANT_HANDOFF === '1') {
    console.error(JSON.stringify({ code: 'RUNNER_AUTHORIZATION_REQUIRED', flow: run.state.id,
      connector: input.id, scopeDigest }));
    const until = Math.min(deadline, Date.now() + 15000);
    const available = async (): Promise<boolean> => {
      if (hasAccess(scope, input.release)) return true;
      if (Date.now() >= until) return false;
      await new Promise(resolve => setTimeout(resolve, 400));
      return available();
    };
    if (await available()) {
      if (!isDeepStrictEqual(input.selection, await input.verify()) || Date.now() >= deadline) return reject('SCOPE_CHANGED');
      await flow.send('turn', { v: 1, turn: { kind: 'goal', goal, goals } }, state => ({ ...state, goals: [] }));
      return;
    }
  }
  const label = input.release.spec.label;
  const wait = await confirm(flow, deadline, goal.id, 'Wait for ' + label + ' access?',
    'The connector is saved. Ask the person running this setup to authorize ' + label +
    ' on this device. Waiting does not grant access. You can also cancel and continue later.',
    'Wait for access', scope);
  if (!wait) return cancel();
  const waiting = { ...goal, working: 'Waiting for runner authorization. This step will continue automatically.' };
  await flow.send('turn', { v: 1, turn: { kind: 'goal', goal: waiting,
    goals: goals.map(step => step.id === goal.id ? waiting : step) } });
  await waitForGrant(run, deadline, () => hasAccess(scope, input.release));
  if (!isDeepStrictEqual(input.selection, await input.verify())) return reject('SCOPE_CHANGED');
  await flow.send('turn', { v: 1, turn: { kind: 'goal', goal, goals } },
    state => ({ ...state, goals: [] }));
}

// Long-poll for cancellation between local grant checks without appending
// identical questions or extending the conversation deadline.
export async function waitForGrant(
  run: Pick<ReturnType<typeof leasedFlow>['flow'], 'next'>, deadline: number, available: () => boolean,
): Promise<void> {
  const now = Date.now();
  if (!Number.isFinite(deadline) || now >= deadline) throw new ConversationStop('CONVERSATION_EXPIRED', false);
  if (available()) return;
  const event = await run.next(Math.min(deadline, now + 5000));
  if (event.kind === 'ended')
    throw new ConversationStop(event.outcome === 'expired' ? 'CONVERSATION_EXPIRED' : 'CONVERSATION_ENDED', true);
  if (event.kind !== 'timeout') return reject('SCOPE_CHANGED');
  return waitForGrant(run, deadline, available);
}

// No proposed program runs before Keep approves it and the service returns
// that same version. Only static route coverage is checked before review.
async function reviewTransfer(
  input: Creation, run: ReturnType<typeof leasedFlow>['flow'], deadline: number, returnToPicker = false,
): Promise<Input | null> {
  if (input.mode === 'configure' || run.state.purpose !== input.mode ||
      run.state.projectId !== input.binding.project || run.state.orgId !== input.binding.organization ||
      run.state.userId !== input.binding.owner || input.proposal.id !== input.id ||
      input.proposal.hash !== input.release.hash ||
      !input.proposal.bindings.some(b => b.project_id === input.binding.project)) return reject('SCOPE_CHANGED');
  const { organization, project, branch } = input.binding;
  const fingerprint = approvalKey(input, run.state.id);
  const upcoming = connectorSteps(input).slice(1);
  const approved = await reviewVersion(interactiveFlow(run), deadline, input.proposal, {
    use: { mode: input.mode, organization, project, branch, ...(returnToPicker ? { return_to_picker: true } : {}) },
    fingerprint, upcoming,
  });
  if (approved === false && returnToPicker) return null;
  if (!approved) return cancel();
  const saved = await input.reload();
  if (saved.hash !== input.release.hash || saved.spec.version !== input.release.spec.version ||
      saved.artifact !== input.proposal.artifact || Date.now() >= deadline) return reject('SCOPE_CHANGED');
  const selection = saved.selection();
  if (selection.configuration || selection.revision !== 0) return reject('SCOPE_CHANGED');
  return { ...input, release: saved, selection, inlineApproval: fingerprint };
}

export async function approveForTransfer(
  input: Creation, run: ReturnType<typeof leasedFlow>['flow'], deadline: number,
): Promise<Input> {
  return (await reviewTransfer(input, run, deadline)) ?? cancel();
}

export async function resolveTransferChoice(
  input: Input | Creation, run: ReturnType<typeof leasedFlow>['flow'], deadline: number, scope: Scope, restartable = false,
): Promise<Input> {
  if ('proposal' in input) return approveForTransfer(input, run, deadline);
  const picked = await chooseTransfer(input, run, deadline, scope, restartable ? 'initial-source' : 'standard');
  if (!('proposal' in picked)) return picked;
  const approved = await reviewTransfer(picked, run, deadline, true);
  if (approved) return approved;
  const existing = await chooseTransfer(input, run, deadline, scope, 'existing-only');
  if ('proposal' in existing) return reject('SCOPE_CHANGED');
  return existing;
}

export async function retrievePortable(input: Input | Creation) {
  const { id, binding, mode, release } = input;
  const { hash, spec } = release;
  const { label, version } = spec;
  const fields = mode === 'configure' ? [] : mappings(mode, input.map);
  checkDomainFields(spec, fields, input.emailDomain);
  const names = fields.map((f) => f.variable);
  const scope = { id, binding, hash, version, mode, fields };
  // A saved template and a new proposal use the same Add/Edit access step.
  // Standalone configuration still requires an already authorized runner.
  const deferred = mode !== 'configure' || 'proposal' in input;
  const singleAdd = mode === 'add' && fields.length === 1 && !input.emailDomain?.length &&
    spec.fields.some(f => f.field === fields[0].field && f.type === 'secret' && f.exposure === 'server') &&
    !/^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(names[0]);
  if (!singleAdd && deferred && !routesFor(scope, release).length) return reject('RUNNER_UNAVAILABLE');
  const agent = input.contract ? planAgent(input.contract, input.planEvents, input.planAgentFd) : undefined;
  const tool = deferred ? undefined : await runnerFor(release, scope).catch(() => reject('RUNNER_UNAVAILABLE'));
  try {
    const deps = await realConversationDeps({
      apiUrl: origin,
      devMode: true,
      setup: async () => reject('APPROVAL_UNAVAILABLE'),
    });
    const identity = await deps.identity();
    if (
      !identity ||
      identity.orgId !== binding.organization ||
      identity.userId !== binding.owner ||
      deps.engine.store
        .list(identity.userId)
        .some((s) => s.folder === deps.folder && s.orgId === identity.orgId)
    )
      return reject('APPROVAL_UNAVAILABLE');

    const about = {
      title: 'Configure ' + label,
      description: 'Select and save the source for this connector.',
    };
    const begin = async (previous?: ReturnType<typeof leasedFlow>['flow']) => {
      if (previous && (
        previous.state.pending || Date.now() >= Date.parse(previous.state.endsAt) ||
        !isDeepStrictEqual(binding, (await location(origin, true)).binding) ||
        ('selection' in input && !isDeepStrictEqual(input.selection, await input.verify())) ||
        deps.engine.store.list(identity.userId).some(s => s.folder === deps.folder &&
          s.orgId === identity.orgId && s.id !== previous.state.id)
      )) return reject('SCOPE_CHANGED');
      const channel = await agent?.prepare();
      const state = await openConversation(deps.engine, {
        ...identity,
        projectId: binding.project,
        folder: deps.folder,
        purpose: mode === 'configure' ? 'setup' : mode,
        ...(mode === 'configure'
          ? { about, listing: { ...about, branch: binding.branch } }
          : retrievalFlowDetails(mode, label, binding.branch, names)),
      });
      try {
        if (previous) {
          // The service already provides the sealed opening link to the authenticated
          // Flows list. Only the fresh ID crosses this conversation, never a URL or pin.
          if (!await previous.end('cancelled', { nextFlow: state.id }, 'SOURCE_RESTARTED'))
            return reject('CONVERSATION_ENDED');
        } else await presentFlow(conversationUrl(deps.keepOrigin, state, deps.engine.localRoot), {
          json: input.json,
          openBy: state.openBy,
          endsAt: state.endsAt,
        });
        if (!(await waitForPage(deps.engine, state.id, Date.parse(state.openBy))))
          reject('CONVERSATION_NOT_OPENED');
      } catch (error) {
        await deps.engine.api.cancel(state.id).catch(() => undefined);
        deps.engine.store.erase(state.userId, state.id);
        throw error;
      }
      return { state, channel };
    };
    const execute = async ({ state, channel }: Awaited<ReturnType<typeof begin>>): Promise<Awaited<ReturnType<
      typeof directAdd | typeof transfer | typeof failRetrieval
    >>> => {
      const protectedEngine = {...deps.engine, ...(singleAdd ? { reuseVariable: names[0] } : {}), validateDashboardValue:(turn:string,name:string,value:string) =>
        name === names[0] && ((singleAdd && /^manual-[0-9]+$/.test(turn)) ||
          (guidedVariable(release) && /^guided-[0-9]+$/.test(turn)))
          ? value.length > 0 && value.length <= 65536 && !value.includes('\0')
          : /^guided-[0-9]+$/.test(turn) && fields.length===1 && fields[0].variable===name &&
        value.length>0 && value.length<=512 && !/[\r\n\0]/.test(value)};
      const lease = leasedFlow(protectedEngine, state);
      const contract = input.contract && channel ? bindPlan(lease.flow, input.contract, channel.emit, channel.suggest) : undefined;
      const run = contract?.flow ?? lease.flow;
      const session = { ...lease, flow: run, contract, reportIdentity: deps.engine.api.reportIdentity };
      try {
        const deadline = Math.min(tool?.expires ?? Infinity, Date.parse(state.endsAt));
        const opened = await run.next(Math.min(deadline, Date.parse(state.openBy)));
        if (opened.kind !== 'hello') return reject('CONVERSATION_NOT_OPENED');
        await contract?.start();
        if (deferred) {
          const candidates = singleAdd && 'selection' in input && input.verifyCandidate
            ? await matchingConnectors(input.selection, [...new Set(input.alternative ?? [])], input.verifyCandidate, 'add') : [];
          if (singleAdd) {
            const count = 'selection' in input && (input.selection.configuration || guidedVariable(release)) ? candidates.length + 1 : 0;
            const source = await chooseAddSource(run, deadline, names[0], count);
            if (source !== 'connector') return await directAdd(session, scope, spec.service, source, deadline, context);
          }
          await contract?.panel('connector.select');
          const approved = await resolveTransferChoice(singleAdd && 'selection' in input
            ? { ...input, alternative: candidates.map(candidate => candidate.id) } : input, run, deadline, scope, singleAdd);
          const selectedScope = { ...scope, id: approved.id, hash: approved.release.hash, version: approved.release.spec.version };
          if (!routesFor(selectedScope, approved.release).length) return reject('RUNNER_UNAVAILABLE');
          if (contract && (approved.release.hash !== hash || approved.release.spec.version !== version))
            return reject('SCOPE_CHANGED');
          if (contract && (approved.inlineApproval || approved.pickerApproval)) await contract.access();
          await waitForAccess(approved, selectedScope, run, deadline);
          if (input.contract) {
            const grant = localGrant(selectedScope);
            const route = approved.release.spec.access.find(a => a.id === grant.access);
            if (!route || routeIssue(input.contract, approved.release, route)) return reject('RUNNER_UNAVAILABLE');
          }
          const authorized = await runnerFor(approved.release, selectedScope).catch(() => reject('RUNNER_UNAVAILABLE'));
          try {
            return await transfer(approved, session, authorized, Math.min(deadline, authorized.expires), input.id);
          } finally {
            authorized.cleanup();
          }
        }
        return await transfer(input, session, tool ?? reject('RUNNER_UNAVAILABLE'), deadline);
      } catch (error) {
        if (singleAdd && error instanceof SourceRestart) {
          try {
            const next = await begin(run);
            return execute(next);
          } catch (failure) {
            // end() erases the old lease even on a lost response. Never send a second end.
            if (!deps.engine.store.load(state.userId, state.id)) return { ok: false, code: 'CONVERSATION_ENDED' };
            return failRetrieval(run, failure);
          }
        }
        const result = await failRetrieval(run, error);
        if (
          error instanceof Error &&
          [
            'RUNNER_UNAVAILABLE',
            'INVALID_FLOW_PROGRESS',
            'CONVERSATION_NOT_OPENED',
            'SIGN_IN_FAILED',
            'ACCOUNT_UNVERIFIED',
            'SCOPE_CHANGED',
            'DISCOVERY_FAILED',
            'READ_FAILED',
          ].includes(error.message)
        )
          return { ...result, code: error.message };
        return result;
      }
    };
    return await execute(await begin());
  } finally {
    agent?.close();
    tool?.cleanup();
  }
}

type Choice = Readonly<{ value: string; label: string }>;
export async function selectSource(choices: readonly Choice[], choose: () => Promise<string | null>) {
  if (!choices.length) return reject('DISCOVERY_FAILED');
  if (choices.length === 1) return choices[0];
  const id = await choose();
  return choices.find((c) => c.value === id) ?? cancel();
}

export async function matchingConnectors(
  current: Selection,
  ids: readonly string[],
  verify: (id: string) => Promise<Selection>,
  mode: Mode = 'edit',
) {
  const saved = current.configuration;
  if (!saved) return [];
  const candidates = await Promise.all(ids.map(async id => {
    const selection = await verify(id).catch(() => null);
    const config = selection?.configuration;
    if (!selection || !config || config.connector_id !== id || id === saved.connector_id ||
        config.organization_id !== saved.organization_id || config.resource !== saved.resource ||
        (mode === 'edit' && (config.account_id !== saved.account_id || config.resource_id !== saved.resource_id)) ||
        !isDeepStrictEqual(config.definition, saved.definition)) return [];
    return [{ id, selection, verify: () => verify(id) }];
  }));
  return candidates.flat();
}

// A saved choice authorizes this selection once. Provider access, source
// verification, issuance and writes still use their independent checks.
export async function chooseTransfer(
  input: Input, run: ReturnType<typeof leasedFlow>['flow'], deadline: number, scope: Scope,
  picker: 'standard' | 'initial-source' | 'existing-only' = 'standard',
): Promise<Input | Creation> {
  const { createNew, selection, mode, release } = input;
  if (mode === 'configure' || !selection.configuration) return input;
  if (scope.mode !== mode || scope.id !== input.id || scope.hash !== release.hash ||
      scope.version !== release.spec.version || !isDeepStrictEqual(scope.binding, input.binding) ||
      run.state.purpose !== mode || run.state.userId !== input.binding.owner ||
      run.state.projectId !== input.binding.project || run.state.orgId !== input.binding.organization)
    return reject('SCOPE_CHANGED');
  const nominated = [...new Set(input.alternative ?? [])];
  const alternatives = input.verifyCandidate
    ? await matchingConnectors(selection, nominated, input.verifyCandidate, mode) : [];
  if (!alternatives.length && !createNew) return input;
  const matches = [input, ...alternatives];
  const { organization, project, branch } = input.binding;
  const connectorChoices = {
    organization, project, branch, service: release.spec.service, fields: mappings(mode, input.map),
    configurations: matches.map(({ id, selection: current }) => {
      const config = current.configuration;
      if (!config || config.connector_id !== id || config.organization_id !== organization ||
          config.definition.hash !== release.hash || config.definition.version !== release.spec.version ||
          current.revision !== config.revision) return reject('SCOPE_CHANGED');
      return config;
    }),
  };
  const options = matches.map(({ id, selection: current }, index) => {
    if (!current.configuration) return reject('SCOPE_CHANGED');
    // The value binds the answer. Keep joins it to the project's authenticated directory for display.
    return { value: id, label: release.spec.label,
      ...(index === 0 ? { description: mode === 'edit' ? 'Current connector' : 'Suggested connector' } : {}) };
  });
  const steps = connectorSteps(input);
  const goal = { ...pickerStep, status: 'started' } as const;
  const goals = [goal, ...steps.slice(1).map(step => ({ ...step, status: 'pending' as const }))];
  const flow = interactiveFlow(run);
  await flow.send('turn', { v: 1, turn: { kind: 'goal', goal, goals } });
  const create = { value: 'create-new', label: 'Create a connector',
    description: 'Review a new ' + release.spec.label + ' connector for this project and sign in separately.' };
  const canCreate = createNew && picker !== 'existing-only';
  const choice = await ask(flow, deadline, 'find', 'Which connector do you want to use?',
    'connector', '^[A-Za-z0-9._-]{1,128}$', canCreate ? [...options, create] : options, undefined, input.id, undefined,
    { connectorChoices, restartable: picker === 'initial-source' });
  if (!choice) return cancel();
  if (!isDeepStrictEqual(await input.verify(), selection)) return reject('SCOPE_CHANGED');
  if (choice === input.id) return { ...input, pickerApproval: pickerKey(input, run.state.id) };
  if (choice === create.value && canCreate) return createNew(run.state.id);
  const selected = alternatives.find(entry => entry.id === choice);
  if (!selected || !isDeepStrictEqual(await selected.verify(), selected.selection)) return reject('SCOPE_CHANGED');
  const picked = { ...input, ...selected };
  return { ...picked, pickerApproval: pickerKey(picked, run.state.id) };
}

const guidedVariable = (release: Portable) => release.spec.access?.some(a => a.method === 'browser' && guidedRoute(release, a.id));

function resourceLabel({ spec }: Portable) {
  const discover = spec.operations.find(op => op.verb === 'discover');
  const resource = spec.resources.find(row => row.id === discover?.resource);
  if (!resource) return reject('INVALID_DEFINITION');
  return spec.label + ' ' + resource.label.toLowerCase();
}

function transferSteps(release: Portable, mode: Input['mode'], count: number) {
  const { label } = release.spec;
  if (guidedVariable(release)) {
    if (mode === 'configure') return reject('RUNNER_UNAVAILABLE');
    return [
      pickerStep,
      { id: 'connector', name: 'Get the ' + label + ' key' },
      { id: 'refine', name: 'Review the variable' },
      { id: 'save', name: (mode === 'add' ? 'Add' : 'Replace') + ' one variable' },
    ] as const;
  }
  const source = resourceLabel(release);
  if (mode === 'configure') return [
    { id: 'find', name: 'Review ' + label },
    { id: 'connector', name: 'Sign in to ' + label },
    { id: 'discover', name: 'Confirm ' + source },
  ] as const;
  const verb = mode === 'add' ? 'Add' : 'Replace';
  return retrievalSteps(release.spec, source, verb + ' ' + count + ' variable' + (count === 1 ? '' : 's'), true);
}

export async function transfer(
  input: Input,
  session: ReturnType<typeof leasedFlow> & Pick<ConversationApi, 'reportIdentity'> & Readonly<{ contract?: ContractSession }>,
  tool: Awaited<ReturnType<typeof runnerFor | typeof apiTool>>,
  deadline: number,
  pinnedId = input.id,
) {
  const { id, binding, mode, release, verify } = input;
  const { hash, spec } = release;
  const { service, label, version } = spec;

  const fields = mode === 'configure' ? [] : mappings(mode, input.map);
  checkDomainFields(spec, fields, input.emailDomain);
  const names = fields.map((f) => f.variable);
  const { flow: run, leased, contract } = session;
  const flow = interactiveFlow(run);
  const valid = async () =>
    isDeepStrictEqual(binding, (await location(origin, true)).binding) && Date.now() < deadline;
  const check = async () => {
    if (flow.state.pending || !(await valid())) reject('SCOPE_CHANGED');
    tool.check();
  };
  const verb = mode === 'add' ? 'Add' : 'Replace';
  const variableOnly = 'collectGuided' in tool;
  const sourceLabel = variableOnly ? label : resourceLabel(release);
  const { selected: alreadySelected, steps: planSteps, upcoming, completed } = transferPlan(input, run.state.id);
  const steps = contract ? planSteps : 'guide' in tool ? planSteps.map(step => {
    if (step.id === 'discover' && input.selection.configuration) return { ...step, name: 'Use the saved ' + sourceLabel };
    if (step.id === 'refine') return { ...step, name: (tool.inspectsKey ? 'Enter and verify the ' : 'Enter the ') + label + ' key' };
    return step;
  }) : planSteps;
  const sync = () => resolveFlowConflicts(flow, deadline, binding.branch, valid, true, undefined, upcoming, completed);
  const synced = mode === 'configure' ? false : await sync();
  const snapshot = async () => {
    const ctx = await context();
    if (
      ctx.orgId !== binding.organization ||
      ctx.projectId !== binding.project ||
      ctx.userId !== binding.owner ||
      ctx.branch !== binding.branch
    )
      return reject('SCOPE_CHANGED');
    if (names.some((n) => variableExists(ctx, n) !== (mode === 'edit')))
      reject(mode === 'add' ? 'VARIABLE_EXISTS' : 'VARIABLE_MISSING');
    return ctx;
  };
  const initial = mode === 'configure' ? undefined : await snapshot();
  const projectName = initial?.keep.project_name ?? 'Current project';
  const target = projectName + ' / ' + binding.branch;
  const progress = async (index: number, status: 'started' | 'succeeded' = 'started') => {
    if (contract) {
      if (index === 0) return contract.panel('connector.review');
      if (index === 1) return contract.panel(variableOnly ? 'access.guided'
        : 'authenticate' in tool ? 'access.oauth-pkce' : 'access.supabase');
      if (index === 2) return contract.panel('select');
      if (index === 4) return status === 'succeeded' ? contract.finish() : contract.save();
      return;
    }
    const position = variableOnly && index >= 3 ? index - 1 : index;
    const goals = steps.map((step, i) => ({
      ...step,
      status: i < position ? 'succeeded' : i === position ? status : 'pending',
    }));
    await flow.send('turn', {
      v: 1,
      turn: {
        kind: 'goal',
        goal: goals[position],
        goals: [...completed, ...(synced ? [{ ...syncGoal, status: 'succeeded' }] : []), ...goals.slice(alreadySelected ? 1 : 0)],
      },
    });
  };
  const facts = {
    service,
    project: binding.project,
    organization: binding.organization,
    branch: binding.branch,
  };
  const definition = {
    id,
    version,
    ...(input.selection.configuration ? { account: input.selection.configuration.account_id } : {}),
  };
  const previous = initial?.keep.variables[names[0]]?.find((e) => e.branch === binding.branch)?.connector;
  const priorSource = previous && previous.source !== 'discovery' ? previous.account_id : undefined;
  if (
    previous?.definition_id &&
    (previous.definition_id !== pinnedId ||
      previous.definition_hash !== hash ||
      previous.definition_version !== version)
  )
    reject('SCOPE_CHANGED');
  if (priorSource && (previous?.provider !== service || previous.source !== fields[0].field))
    reject('SCOPE_CHANGED');
  const { configuration } = input.selection;
  if (priorSource && configuration && priorSource !== configuration.resource_id) reject('SCOPE_CHANGED');
  const originalHash = initial?.keep.variables[names[0]]?.find(v => v.branch === binding.branch)?.value_hash;
  if (variableOnly && (configuration || input.selection.revision !== 0 || mode === 'configure' ||
      (mode === 'edit' && (previous?.account_id !== undefined || previous?.provider !== service ||
        previous.source !== fields[0].field || previous.definition_id !== id || id !== pinnedId || !originalHash))))
    return reject('SCOPE_CHANGED');
  if (!variableOnly && contract && mode === 'edit' && (!originalHash || !priorSource || !configuration ||
      previous?.definition_id !== id || id !== pinnedId)) return reject('SCOPE_CHANGED');
  const expected = configuration?.resource_id ?? priorSource;
  const requireCurrent = async (selection: Selection) => {
    if (!isDeepStrictEqual(await verify(), selection)) reject('SCOPE_CHANGED');
  };
  if (!alreadySelected) {
    await progress(0);
    if (
      !(await confirm(
        flow,
        deadline,
        'find',
        'Use this connector?',
        [
          label + ' v' + version,
          ...(mode === 'configure' ? [] : [target]),
        ].join('\n'),
        'Use this connector',
        [binding, hash, definition],
        mode === 'configure' ? undefined : { ...facts, definition, ...(expected ? { source: expected } : {}) },
      ))
    )
      cancel();
  }
  await requireCurrent(input.selection);
  const validate = async (current: Selection) => {
    await check();
    await requireCurrent(current);
  };
  const accessStep = () => progress(1);
  const writeValues = async (
    base: ResolvedContext, current: ResolvedContext, seen: Awaited<ReturnType<typeof checkedSnapshot>>,
    active: Selection, values: readonly Readonly<{ field: string; variable: string; value: string }>[],
    method: string, source?: string,
  ) => {
    if (!isDeepStrictEqual(values.map(({ field, variable }) => ({ field, variable })), fields)) return reject('READ_FAILED');
    const entries = values.flatMap(({ field, variable, value }) => {
      const action = classifyPipedWrite(current, variable, value);
      if (mode === 'add' && action !== 'created') reject('VARIABLE_EXISTS');
      if (action === 'unchanged') return [];
      return [
        {
          varName: variable,
          value,
          entry: {
            provider: service,
            label,
            source: field,
            ...(source ? { account_id: source } : {}),
            mode: method,
            definition_id: id,
            definition_version: version,
            definition_hash: hash,
            created_at: Math.floor(Date.now() / 1000),
            fingerprint: 'hidden',
          },
        },
      ];
    });
    await check();
    await requireCurrent(active);
    await checkedSnapshot(base, await snapshot(), names);
    if (entries.length) await writeImportedAndSync(current, entries, { push: true, seen });
    return entries.map((e) => e.varName);
  };
  const refresh = async () => {
    if (!initial) return reject('SCOPE_CHANGED');
    if (contract && (mode === 'edit' || run.state.goals.some(g => g.id === 'save' && g.status === 'started')))
      return reject('SCOPE_CHANGED');
    await sync();
    const fresh = await snapshot();
    if (
      fresh.keep.project_name !== projectName ||
      names.some(
        (n) =>
          !isDeepStrictEqual(
            initial.keep.variables[n]?.find((v) => v.branch === binding.branch)?.connector,
            fresh.keep.variables[n]?.find((v) => v.branch === binding.branch)?.connector,
          ),
      )
    )
      reject('SCOPE_CHANGED');
    await progress(3);
    return fresh;
  };
  const finishTransfer = async (saved: readonly string[], method: string) => {
    const finish = async () => {
      await progress(4, 'succeeded');
      const display = [target, ...names.map((n) => n + (saved.includes(n) ? ' — saved' : ' — unchanged'))].join(
        '\n',
      );
      await flow.send('turn', { v: 1, turn: { kind: 'display', id: 'saved-' + flow.nextNumber, display } });
      return run.end('succeeded', {
        saved,
        provider: service,
        mode,
        method,
        project: { name: projectName },
        branch: { name: binding.branch },
      });
    };
    const ended = await finish().catch(() => false);
    return { ok: true, code: saved.length ? 'SAVED' : 'UNCHANGED', id, version, hash, saved, ended, mode,
      ...(input.contract?.action === 'rotate' ? { action: 'rotate', revoked: false } : {}) };
  };

  // The definition has already been approved and read back. This answer is
  // exclusively the mapped variable value. Never use it to configure a source.
  if ('collectGuided' in tool) {
    if (!initial || fields.length !== 1) return reject('SCOPE_CHANGED');
    await accessStep();
    const value = await tool.collectGuided(flow, deadline, () => validate(input.selection));
    const save = async (base: ResolvedContext) => {
      await validate(input.selection);
      if (mode === 'edit' && base.keep.variables[names[0]]?.find(v => v.branch === binding.branch)?.value_hash !== originalHash)
        return reject('SCOPE_CHANGED');
      await progress(3);
      await contract?.panel('mapping.confirm');
      if (!await confirm(flow, deadline, contract ? 'save' : { goal: 'refine', action: 'write' },
        verb + ' ' + names[0] + ' in Capy?', [target, names[0]].join('\n'), verb,
        [binding, hash, definition, fields, originalHash])) return cancel();
      await validate(input.selection);
      const current = await snapshot();
      const seen = await checkedSnapshot(base, current, names);
      await progress(4);
      return leased(async writer => {
        if (writer.state.pending || Date.now() >= deadline) return reject('SCOPE_CHANGED');
        return writeValues(base, current, seen, input.selection, [{ ...fields[0], value }], 'dashboard');
      });
    };
    return finishTransfer(await withFreshSnapshot(initial, save, refresh), 'dashboard');
  }
  const attempt = async ({ selection, sourceLabel: pinnedLabel, inputs: previousInputs }: Checkpoint) => {
    await validate(selection);
    await accessStep();
    const { configuration, revision } = selection;
    const expected = configuration?.resource_id ?? priorSource;
    const login = async () => {
      try {
        return 'authenticate' in tool
          ? await tool.authenticate(flow, deadline, check).then(authorized => ({ authorized, revoke: authorized.revoke }))
          : { authorized: tool, revoke: undefined };
      } catch (error) {
        if (error instanceof Error && error.message === 'SIGN_IN_FAILED') throw new ProviderFailure('signin', 'signin');
        throw error;
      }
    };
    const { authorized, revoke } = await login();
    const api = 'method' in authorized ? authorized : undefined;
    const guided = 'guide' in authorized ? authorized : undefined;
    const method = guided ? 'dashboard' : api ? 'api' : 'cli';
    // A selected account-scoped binding pins the destination, never access.
    // Guided entry checks the credential against this identity before review.
    const savedTarget = guided && mode !== 'configure' && configuration
      ? guided.savedSource(configuration.resource_id, configuration.account_id, pinnedLabel, sourceLabel)
      : undefined;
    try {
      const access = savedTarget || await authorized.login(flow, deadline, check);
      if (!access) throw new ProviderFailure('signin', 'signin');
      await progress(2);
      await validate(selection);
      const rows = savedTarget ? [savedTarget] : typeof access === 'object' && 'sources' in access
        ? access.sources : await authorized.discover();
      const projects = rows.filter(
        (p) => (!expected || p.id === expected) && (!configuration || configuration.account_id === p.account_id),
      );
      if (!projects.length) {
        const reason = !guided ? 'source' : rows.length ? 'differentSource' : 'noEligibleSource';
        throw new ProviderFailure(reason, 'discover');
      }
      if (input.emailDomain?.length && !api) return reject('INVALID_VARIABLES');
      const choices = projects.map((p) => ({ value: p.id, label: p.label }));
      const choose = () => ask(flow, deadline, 'discover', 'Choose a ' + sourceLabel,
        'source', '^[A-Za-z0-9._-]{1,128}$', choices);
      const resource = spec.operations.find(op => op.verb === 'discover')?.resource;
      const account = projects[0].account_id;
      const candidate = contract && !expected && !guided && account && resource &&
        projects.every(p => p.account_id === account) && ['domain', 'project', 'price', 'product', 'subscription'].includes(resource)
        ? await contract.candidate(resource, account, deadline, value =>
          projects.filter(p => p.id === value).length === 1, undefined, choices.length) : undefined;
      if (candidate) await validate(selection);
      const userChoice = !expected && !guided && contract && !candidate ? await choose() ?? cancel() : undefined;
      const selected = candidate || userChoice
        ? choices.find(c => c.value === (candidate ?? userChoice)) ?? cancel()
        : guided?.explicitSelection && !configuration && choices.length === 1
          ? (await choose()) === choices[0].value ? choices[0] : cancel()
          : await selectSource(choices, choose);
      if (pinnedLabel !== undefined && pinnedLabel !== selected.label) return reject('SCOPE_CHANGED');
      const source = selected.value;
      const discovered = projects.find((p) => p.id === source);
      if (!discovered?.account_id) return reject('ACCOUNT_UNVERIFIED');
      const ready = async (): Promise<void> => {
        if (!api) return;
        await check();
        await requireCurrent(selection);
        const inspection = await api.inspect(discovered);
        if (inspection.ready) return;
        const details = inspection.records.map(record => JSON.stringify(record)).join('\n');
        if (!(await confirm(flow, deadline, 'discover', 'Recheck requirements?', details || selected.label,
          'Recheck', [binding, hash, discovered, inspection]))) return cancel();
        return ready();
      };
      await ready();
      const chosen =
        configuration ??
        sourceRecord({ id, organization: binding.organization, release }, revision + 1, discovered);
      const active = { configuration: chosen, revision: chosen.revision };
      if (!configuration) {
        await check();
        await requireCurrent(selection);
        if (!(await requestSourceSave(flow, deadline, chosen, selected.label))) return cancel();
        await requireCurrent(active);
      }
      // Identity is display-only. Losing the metadata response must never repeat a provider or Keep write.
      const flowId = run.state.id;
      const remember = async (used: boolean) => {
        if (savedTarget && !used) return;
        const identity = sourceIdentity(chosen, savedTarget ? { ...discovered, label: '' } : discovered, used,
          'accountLabel' in authorized ? authorized.accountLabel : undefined);
        if (identity && session.reportIdentity)
          await session.reportIdentity(flowId, identity).catch(() => undefined);
      };
      await remember(false);
      if (mode === 'configure') {
        await check();
        await requireCurrent(active);
        await progress(2, 'succeeded');
        const ended = await run.end('succeeded', {
          configurationSaved: true,
          version,
          revision: chosen.revision,
          hash,
        });
        return {
          ok: true,
          code: configuration ? 'VERIFIED' : 'CONFIGURED',
          id,
          version,
          hash,
          revision: chosen.revision,
          ended,
        };
      }
      if (!initial) return reject('SCOPE_CHANGED');
      await progress(3);
      const emailFields = api ? spec.fields.filter(f => f.type === 'email' &&
        fields.some(m => m.field === f.field)) : [];
      const inputs = previousInputs ?? await emailFields.reduce(async (previous, field) => {
        const values = await previous;
        await contract?.panel('text');
        const domain = input.emailDomain?.includes(field.field) || (contract && resource === 'domain') ? selected.label : undefined;
        const rule = emailRule(domain);
        const suggestion = domain && discovered.account_id ? await contract?.candidate(field.field, discovered.account_id, deadline,
          v => new RegExp(rule.pattern, 'u').test(v), source) : undefined;
        const value = suggestion ?? await ask(flow, deadline, 'refine', field.label + ' · ' + selected.label,
          field.field, rule.pattern, undefined, undefined, undefined, rule.hint);
        if (!value) return cancel();
        return { ...values, [field.field]: checkedEmail(value, domain) };
      }, Promise.resolve<Readonly<Record<string, string>>>({}));
      try {
        const save = async (base: ResolvedContext) => {
          await check();
          const priorHash = mode === 'edit' && priorSource && previous?.definition_id === pinnedId
            ? base.keep.variables[names[0]]?.find(v => v.branch === binding.branch)?.value_hash : undefined;
          if (contract && mode === 'edit' && priorHash !== originalHash) return reject('SCOPE_CHANGED');
          const plan = await api?.prepare(discovered, mode, inputs, priorHash);
          const guidedValues = await guided?.guide(flow, deadline, discovered, () => validate(active));
          const approval = plan?.approval;
          if (contract && mode === 'edit' && !!approval !== (input.contract?.action === 'rotate'))
            return reject('SCOPE_CHANGED');
          if (approval) await contract?.panel('issue.confirm');
          if (approval && !(await confirm(flow, deadline, { goal: 'refine', action: 'issue' }, 'Create a scoped credential?',
            [selected.label, ...approval.scopes].join('\n'), 'Create',
            [binding, hash, chosen, approval]))) return cancel();
          await contract?.panel('mapping.confirm');
          const display = [
            sourceLabel + ' ' + selected.label,
            target,
            ...fields.map((f) => spec.fields.find((x) => x.field === f.field)!.label + ' → ' + f.variable),
          ].join('\n');
          if (
            !(await confirm(
              flow,
              deadline,
              'refine',
              verb + ' these variables in Capy?',
              display,
              verb,
              [binding, hash, mode, fields, source, inputs],
              {
                ...facts,
                source,
                review: {
                  method,
                  issue: !!approval,
                  ...(plan?.sealed ? {sealed:true} : {}),
                  fields,
                  ...(guided || api || choices.length === 1 ? { sourceLabel: selected.label } : {}),
                },
              },
            ))
          )
            cancel();
          await check();
          await requireCurrent(active);
          const current = await snapshot();
          const seen = await checkedSnapshot(base, current, names);
          await progress(4);
          return leased(async (writer) => {
            if (writer.state.pending || Date.now() >= deadline) reject('SCOPE_CHANGED');
            const boundTarget = guidedValues && (savedTarget || chosen.account_id === source || guided?.pinnedTarget);
            if (!boundTarget) {
              const accessible = (await authorized.discover()).filter((r) => r.id === source && r.account_id === chosen.account_id);
              if (!accessible.length) throw new ProviderFailure('source', 'discover');
              if (accessible.length !== 1 || accessible[0].label !== selected.label) return reject('SCOPE_CHANGED');
            }
            const values = guidedValues ?? (plan ? await plan.collect(approval) : 'read' in authorized ? authorized.read(source) : reject('READ_FAILED'));
            return writeValues(base, current, seen, active, values, method, source);
          });
        };
        const saved = await withFreshSnapshot(initial, save, refresh);
        await remember(true);
        return finishTransfer(saved, method);
      } catch (error) {
        if (error instanceof ProviderFailure || error instanceof UnconfirmedIssue)
          throw new AfterSelection({ selection: active, sourceLabel: selected.label, inputs }, error);
        throw error;
      }
    } finally {
      await revoke?.();
    }
  };
  const recovery = 'resetSession' in tool
    ? { resetSession: tool.resetSession, resource: spec.operations.find(op => op.verb === 'discover')?.resource }
    : {};
  return withAccessRecovery({ flow, deadline, label, check: validate, accessStep, ...recovery,
    ...(contract ? { canRetry: () => run.state.goals.some(g => g.id === 'connector' && g.status === 'started') } : {}) }, { selection: input.selection }, attempt);
}
