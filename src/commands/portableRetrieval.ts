import { checkIssuer, openedForWrite, writeRequest } from '../portable/writeRequest';
import { oauthRoute } from '../portable/oauthCapability';
import { mappings } from '../portable/mappings';
export { mappings } from '../portable/mappings';
import { activeConnectorDeployment } from '../config/connectorDeployment';
import { continuousId } from './continuousFlow';
import { guidedRoute } from '../portable/guidedEntry';
import { bindPlan, StoppedBeforeEffect, type ContractSession } from '../portable/planSession';
import { planAgent } from '../portable/planAgent';
import { routeIssue, type FlowPlan } from '../portable/flowContract';
import { SourceRestart } from '../connectors/sourceRestart';
import { ProviderFailure, UnconfirmedIssue } from '../portable/providerFailure';
import { AfterSelection, withAccessRecovery, type Checkpoint } from '../portable/recoverAccess';
import { isPublicResource, validPublicInput, validReviewAddress } from '../portable/publicInputs';
import { resolveInput } from '../portable/resolveInput';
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
import { displayName, sourceIdentity } from '../portable/sourceIdentity';
import type { ConversationApi } from '../conversation/api';
import { runnerCoverage } from '../portable/coverage';
import { runnerFor } from '../portable/runnerFor';
import type { Portable } from '../portable/exercise';
import { location } from './connectorLocation';
import { resolveContext, writeImportedAndSync, type ResolvedContext } from './connectors/shared';
import { variableExists, classifyPipedWrite } from './pipedWrite';
import { checkedSnapshot, failRetrieval, waitForPage, withFreshSnapshot } from './retrieveCommand';
import { realConversationDeps } from './setupConversation';

const reject = (code: string): never => {
  throw new Error(code);
};
const cancel = (): never => {
  throw new FlowDeclined();
};
const context = () =>
  resolveContext({
    apiUrl: activeConnectorDeployment().api,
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
  json?: boolean;
  selection: Selection;
  inlineApproval?: string;
  pickerApproval?: string;
  alternative?: readonly string[];
  createNew?: (requestId: string, beforeCreate?: () => Promise<void>) => Promise<Creation>;
  verify: () => Promise<Selection>;
  verifyCandidate?: (id: string) => Promise<Selection>;
}>;

type Creation = Omit<Input, 'selection' | 'createNew' | 'alternative' | 'inlineApproval' | 'pickerApproval'> & Readonly<{
  proposal: Parameters<typeof reviewVersion>[2];
  reload: () => Promise<Portable & Readonly<{ selection: () => Selection }>>;
}>;

// Bind this decision to the current conversation and exact proposed transfer.
// A saved version alone never counts as approval for a different Add or Edit.
function approvalKey(input: Input | Creation, flow: string) {
  const { id, binding, release, map, mode } = input;
  return createHash('sha256').update(JSON.stringify([
    flow, id, binding.owner, binding.organization, binding.project, binding.branch,
    mode, release.hash, release.spec.version, map,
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
  // Detached supervisors observe the local goal. Direct JSON callers receive
  // the same request on stderr. Only a matching grant can satisfy it.
  if (input.json) {
    if (!continuousId()) {
      console.error(JSON.stringify({ code: 'RUNNER_AUTHORIZATION_REQUIRED', flow: run.state.id,
        connector: input.id, scopeDigest }));
    }
    const until = Math.min(deadline, Date.now() + 15000);
    const available = async (): Promise<boolean> => {
      if (hasAccess(scope, input.release)) return true;
      const remaining = until - Date.now();
      if (remaining <= 0) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 400)));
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
  const { writeRequest: request } = run.state;
  if (request) {
    const eligible = returnToPicker
      ? request.create && !request.instances.includes(input.id)
      : request.draft && request.instances[0] === input.id && request.intentRevision === input.proposal.revision;
    if (!eligible || input.proposal.bindings.length !== 1 || request.hash !== input.release.hash ||
        request.action !== input.mode || request.branch !== branch ||
        request.connector !== input.release.spec.id + '@' + input.release.spec.version ||
        !isDeepStrictEqual(request.fields, mappings(input.mode, input.map)) ||
        !isDeepStrictEqual(input.binding, (await location(activeConnectorDeployment().api, true)).binding) ||
        Date.now() >= deadline) return reject('SCOPE_CHANGED');
  }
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
  beforeCreate?: () => Promise<void>,
): Promise<Input> {
  if ('proposal' in input) return approveForTransfer(input, run, deadline);
  const picked = await chooseTransfer(input, run, deadline, scope, restartable ? 'initial-source' : 'standard', beforeCreate);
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
  if (!input.contract && spec.operations.some(op => op.verb === 'mint' &&
      op.access.some(access => oauthRoute(spec, access) === 'oauth-pkce') &&
      fields.some(m => op.fields.includes(m.field)))) return reject('RUNNER_UNAVAILABLE');
  const names = fields.map((f) => f.variable);
  const scope = { id, binding, hash, version, mode, fields };
  // A saved template and a new proposal use the same Add/Edit access step.
  // Standalone configuration still requires an already authorized runner.
  const deferred = mode !== 'configure' || 'proposal' in input;
  const singleAdd = mode === 'add' && fields.length === 1 &&
    spec.fields.some(f => f.field === fields[0].field && f.type === 'secret' && f.exposure === 'server') &&
    !/^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(names[0]);
  if (!singleAdd && deferred && !routesFor(scope, release).length) return reject('RUNNER_UNAVAILABLE');
  const plan = input.contract;
  const request = plan && plan.action !== 'rotate' ? writeRequest({
    scope, plan, spec, access: spec.access.filter(route =>
      routesFor(scope, release).some(r => r.id === route.id) && !routeIssue(plan, release, route)).map(route => route.id),
    ...('proposal' in input
      ? { intentRevision: input.proposal.revision, alternatives: [], createNew: false }
      : { selection: input.selection, alternatives: input.alternative ?? [], createNew: !!input.createNew }),
  }) : undefined;
  const agent = input.contract ? planAgent(input.contract, input.planEvents, input.planAgentFd) : undefined;
  const tool = deferred ? undefined : await runnerFor(release, scope).catch(() => reject('RUNNER_UNAVAILABLE'));
  try {
    const deps = await realConversationDeps({
      apiUrl: activeConnectorDeployment().api,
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
        !isDeepStrictEqual(binding, (await location(activeConnectorDeployment().api, true)).binding) ||
        ('selection' in input && !isDeepStrictEqual(input.selection, await input.verify())) ||
        deps.engine.store.list(identity.userId).some(s => s.folder === deps.folder &&
          s.orgId === identity.orgId && s.id !== previous.state.id)
      )) return reject('SCOPE_CHANGED');
      const channel = await agent?.prepare();
      const state = await openConversation(deps.engine, {
        ...identity,
        ...(request ? { writeRequest: request } : {}),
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
          && value.length > 0 && value.length <= 65536 && !value.includes('\0')};
      const lease = leasedFlow(protectedEngine, state);
      const contract = input.contract && channel ? bindPlan(lease.flow, input.contract, channel.emit, channel.suggest) : undefined;
      const run = contract?.flow ?? lease.flow;
      const session = { ...lease, flow: run, contract, reportIdentity: deps.engine.api.reportIdentity };
      try {
        const deadline = Math.min(tool?.expires ?? Infinity, Date.parse(state.endsAt));
        const opened = await run.next(Math.min(deadline, Date.parse(state.openBy)));
        if (opened.kind !== 'hello') return reject('CONVERSATION_NOT_OPENED');
        if (request && (!contract || !openedForWrite(run.state) || !isDeepStrictEqual(request, run.state.writeRequest)))
          return reject('SCOPE_CHANGED');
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
            ? { ...input, alternative: candidates.map(candidate => candidate.id) } : input, run, deadline, scope, singleAdd,
            () => lease.writeCheck(deadline));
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
        // The verified page end already closed the conversation and erased recovery.
        if (error instanceof StoppedBeforeEffect) return { ok: false, code: 'DECLINED' };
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
  picker: 'standard' | 'initial-source' | 'existing-only' = 'standard', beforeCreate?: () => Promise<void>,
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
  if (choice === create.value && canCreate) {
    if (run.state.writeRequest) {
      if (!run.state.writeRequest.create || !beforeCreate) return reject('SCOPE_CHANGED');
      return createNew(run.state.id, beforeCreate);
    }
    return createNew(run.state.id);
  }
  if (run.state.writeRequest && !run.state.writeRequest.instances.includes(choice)) return reject('SCOPE_CHANGED');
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
  const names = fields.map((f) => f.variable);
  const { flow: run, leased, contract } = session;
  const flow = interactiveFlow(run);
  const request = run.state.writeRequest;
  if (request && (!contract || request.action !== mode || request.hash !== hash ||
      request.service !== service || request.connector !== spec.id + '@' + version ||
      request.project !== binding.project || request.organization !== binding.organization ||
      request.branch !== binding.branch || run.state.userId !== binding.owner || !openedForWrite(run.state) ||
      !isDeepStrictEqual(request.fields, fields) ||
      !(request.instances.includes(id) || (request.create && input.inlineApproval)) ||
      (id === request.instances[0] && (request.revision !== input.selection.revision ||
        !isDeepStrictEqual(request.configuration, input.selection.configuration))))) return reject('SCOPE_CHANGED');
  const valid = async () =>
    isDeepStrictEqual(binding, (await location(activeConnectorDeployment().api, true)).binding) && Date.now() < deadline;
  const check = async () => {
    if (flow.state.pending || !(await valid())) reject('SCOPE_CHANGED');
    tool.check();
  };
  const verb = mode === 'add' ? 'Add' : 'Replace';
  const variableOnly = 'collectGuided' in tool;
  const sourceLabel = variableOnly ? label : resourceLabel(release);
  const { selected: alreadySelected, steps, upcoming, completed } = transferPlan(input, run.state.id);
  const sync = () => resolveFlowConflicts(flow, deadline, binding.branch, async () => {
    if (!await valid()) return false;
    if (request) await session.writeCheck(deadline);
    return true;
  }, true, undefined, upcoming, completed);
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
      if (index === 1) return contract.access();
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
        undefined, 'use',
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
    if (flow.state.pending || Date.now() >= deadline) return reject('SCOPE_CHANGED');
    if (entries.length) {
      if (request) await session.writeCheck(deadline);
      await writeImportedAndSync(current, entries, { push: true, seen });
    }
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
  // A pre-write conflict may refresh the destination snapshot. Revalidate
  // against the same selection without replaying typed effects or collecting
  // twice. Once save starts the original stop-on-drift rule still applies.
  const snapshotForSave = (base: ResolvedContext, selection: Selection) => {
    const inspect = async (candidate: ResolvedContext) => {
      await validate(selection);
      const current = await snapshot();
      const seen = await checkedSnapshot(candidate, current, names);
      return { candidate, current, seen };
    };
    return request ? withFreshSnapshot(base, inspect, refresh) : inspect(base);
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
        [binding, hash, definition, fields, originalHash], undefined, undefined, 'save')) return cancel();
      const { candidate, current, seen } = await snapshotForSave(base, input.selection);
      await progress(4);
      return leased(async writer => {
        if (writer.state.pending || Date.now() >= deadline) return reject('SCOPE_CHANGED');
        return writeValues(candidate, current, seen, input.selection, [{ ...fields[0], value }], 'dashboard');
      });
    };
    return finishTransfer(await (request ? save(initial) : withFreshSnapshot(initial, save, refresh)), 'dashboard');
  }
  const attempt = async ({ selection, inputs: previousInputs }: Checkpoint) => {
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
    const method = api ? 'api' : 'cli';
    try {
      if (!(await authorized.login(flow, deadline, check))) throw new ProviderFailure('signin', 'signin');
      await progress(2);
      await validate(selection);
      const rows = await authorized.discover();
      const projects = rows.filter(
        (p) => (!expected || p.id === expected) && (!configuration || configuration.account_id === p.account_id),
      );
      if (!projects.length) throw new ProviderFailure('source', 'discover');
      const choices = projects.map(({ id, account_id, label }) => ({
        value: id,
        label: displayName(label, [id, account_id ?? '']) ?? '',
      }));
      const sourceOptions = request && !expected ? projects.map(project => ({
        id: project.id, account: project.account_id ?? reject('ACCOUNT_UNVERIFIED'),
      })) : undefined;
      if (sourceOptions && new Set(sourceOptions.map(item => item.id)).size !== sourceOptions.length)
        return reject('SCOPE_CHANGED');
      const choose = () => ask(flow, deadline, 'discover', 'Choose a ' + sourceLabel,
        'source', '^[A-Za-z0-9._-]{1,128}$', choices, undefined, undefined, undefined, undefined, sourceOptions);
      const resource = spec.operations.find(op => op.verb === 'discover')?.resource;
      const account = projects[0].account_id;
      const candidate = contract && !expected && account && resource &&
        projects.every(p => p.account_id === account) && isPublicResource(resource)
        ? await contract.candidate(resource, account, deadline, value =>
          projects.filter(p => p.id === value).length === 1, { inputKind: 'reference', count: choices.length }) : undefined;
      if (candidate) await validate(selection);
      const userChoice = !expected && contract && !candidate ? await choose() ?? cancel() : undefined;
      const selected = candidate || userChoice
        ? choices.find(c => c.value === (candidate ?? userChoice)) ?? cancel()
        : await selectSource(choices, choose);
      const source = selected.value;
      const discovered = projects.find((p) => p.id === source);
      if (!discovered?.account_id) return reject('ACCOUNT_UNVERIFIED');
      const ready = async (): Promise<void> => {
        if (!api?.inspect) return;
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
        if (request && !request.configure) return reject('SCOPE_CHANGED');
        if (!(await requestSourceSave(flow, deadline, chosen, selected.label, !!candidate))) return cancel();
        await requireCurrent(active);
      }
      // Identity is display-only. Losing the metadata response must never repeat a provider or Keep write.
      const flowId = run.state.id;
      const remember = async (used: boolean) => {
        const identity = sourceIdentity(chosen, discovered, used,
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
      const inputs = await emailFields.reduce(async (previous, field) => {
        const values = await previous;
        const declaration = api?.inputRules.find(rule => rule.field === field.field && rule.type === field.type);
        const rule = declaration ? await resolveInput(declaration, { id: discovered.id, label: discovered.label }) : undefined;
        const normalize = (candidate: string) => {
          if (!validReviewAddress(candidate)) return;
          const result = rule ? rule.validate(candidate) : candidate;
          return validReviewAddress(result) ? result : undefined;
        };
        if (previousInputs) {
          const value = previousInputs[field.field];
          if (!value || normalize(value) !== value) return reject('INVALID_VARIABLES');
          return { ...values, [field.field]: value };
        }
        await contract?.panel('text');
        const suggestion = rule && discovered.account_id && resource && isPublicResource(resource)
          ? await contract?.candidate(field.field, discovered.account_id, deadline,
          v => validPublicInput('email', normalize(v)), { inputKind: 'email', parent: source }) : undefined;
        const value = suggestion ?? await ask(flow, deadline, 'refine', field.label + ' · ' + selected.label,
          field.field, rule?.pattern ?? '^[^@\\s]+@[^@\\s]+$', undefined, undefined, undefined, rule?.hint);
        if (!value) return cancel();
        return { ...values, [field.field]: normalize(value) ?? reject('INVALID_VARIABLES') };
      }, Promise.resolve<Readonly<Record<string, string>>>({}));
      try {
        const save = async (before: ResolvedContext) => {
          await check();
          const priorHash = mode === 'edit' && priorSource && previous?.definition_id === pinnedId
            ? before.keep.variables[names[0]]?.find(v => v.branch === binding.branch)?.value_hash : undefined;
          if (contract && mode === 'edit' && priorHash !== originalHash) return reject('SCOPE_CHANGED');
          const plan = await api?.prepare(discovered, mode, inputs, priorHash);
          const approval = plan?.approval;
          if (contract && mode === 'edit' && !!approval !== (input.contract?.action === 'rotate'))
            return reject('SCOPE_CHANGED');
          if (approval && request) {
            if (!api) return reject('SCOPE_CHANGED');
            checkIssuer(request, spec, api.access, approval.scopes);
          }
          if (approval) await contract?.panel('issue.confirm');
          if (approval && !(await confirm(flow, deadline, { goal: 'refine', action: 'issue' }, 'Create a scoped credential?',
            [selected.label, ...approval.scopes].join('\n'), 'Create',
            [binding, hash, chosen, approval], undefined, undefined, 'issue'))) return cancel();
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
                  fields: fields.map(mapping => Object.hasOwn(inputs, mapping.field)
                    ? { ...mapping, publicInput: inputs[mapping.field] } : mapping),
                  ...(selected.label && (api || choices.length === 1) ? { sourceLabel: selected.label } : {}),
                },
              },
              undefined, 'mapping',
            ))
          )
            cancel();
          const { candidate: base } = await snapshotForSave(before, active);
          await progress(4);
          return leased(async (writer) => {
            if (writer.state.pending || Date.now() >= deadline) reject('SCOPE_CHANGED');
            const accessible = (await authorized.discover()).filter((r) => r.id === source && r.account_id === chosen.account_id);
            if (!accessible.length) throw new ProviderFailure('source', 'discover');
            if (accessible.length !== 1) return reject('SCOPE_CHANGED');
            // Discovery may outlast the conversation or the facts the person reviewed.
            if (writer.state.pending || Date.now() >= deadline) return reject('SCOPE_CHANGED');
            const current = await snapshot();
            const seen = await checkedSnapshot(base, current, names);
            await validate(active);
            if (writer.state.pending || Date.now() >= deadline) return reject('SCOPE_CHANGED');
            const beforeIssue = request && approval ? async () => {
              if (writer.state.pending || Date.now() >= deadline) return reject('SCOPE_CHANGED');
              await checkedSnapshot(base, await snapshot(), names);
              await validate(active);
              await session.writeCheck(deadline);
            } : undefined;
            const values = plan ? await plan.collect(approval, beforeIssue) : 'read' in authorized ? authorized.read(source) : reject('READ_FAILED');
            return writeValues(base, current, seen, active, values, method, source);
          });
        };
        const saved = await (request ? save(initial) : withFreshSnapshot(initial, save, refresh));
        await remember(true);
        return finishTransfer(saved, method);
      } catch (error) {
        if (error instanceof ProviderFailure || error instanceof UnconfirmedIssue)
          throw new AfterSelection({ selection: active, inputs }, error);
        throw error;
      }
    } finally {
      await revoke?.();
    }
  };
  return withAccessRecovery({ flow, deadline, label, check: validate, accessStep,
    ...(contract ? { canRetry: () => run.state.goals.some(g => g.id === 'connector' && g.status === 'started') } : {}) }, { selection: input.selection }, attempt);
}
