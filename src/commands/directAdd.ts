import { openedForWrite } from '../portable/writeRequest';
import { activeConnectorDeployment } from '../config/connectorDeployment';
import { checkSourceRestart } from '../connectors/sourceRestart';
import { isDeepStrictEqual } from 'node:util';
import { ask } from '../connectors/dashboardInput';
import { confirm, interactiveFlow, syncGoal } from '../connectors/retrievalEngine';
import { FlowDeclined, resolveFlowConflicts } from '../connectors/resolveFlowConflicts';
import type { SavedPick } from '../conversation/protocol';
import type { leasedFlow } from '../portable/leasedFlow';
import type { Scope } from '../portable/localTool';
import { resolveSecretValue } from '../ui/secretsScreen';
import { location } from './connectorLocation';
import { writeAndSync, type ResolvedContext } from './connectors/shared';
import { variableExists } from './pipedWrite';
import { checkedSnapshot, withFreshSnapshot } from './retrieveCommand';
import { createLocationDecryptor } from './secretsValueDecryptor';

type Session = ReturnType<typeof leasedFlow> & Readonly<{ contract?: import('../portable/planSession').ContractSession }>;
const start = { id: 'value-source', name: 'Choose a source' } as const;
const completed = [{ ...start, status: 'succeeded' }] as const;
const refuse = (code = 'SCOPE_CHANGED'): never => { throw new Error(code); };
const decline = (): never => { throw new FlowDeclined(); };

export async function chooseAddSource(run: Session['flow'], deadline: number, variable: string, count: number) {
  const flow = interactiveFlow(run);
  const goal = { ...start, status: 'started' };
  await flow.send('turn', { v: 1, turn: { kind: 'goal', goal, goals: [goal] } });
  const connector = 'connector-' + count;
  const choice = await ask(flow, deadline, start.id, 'How would you like to set ' + variable + '?',
    'value_source', '^[a-z0-9-]+$', [
      { value: connector, label: count ? 'Connector (' + count + ' saved)' : 'Create Connector' },
      { value: 'existing', label: 'Use Existing Value' },
      { value: 'manual', label: 'Manually Enter' },
    ]);
  if (choice === connector) return 'connector';
  if (choice === 'manual' || choice === 'existing') return choice;
  return decline();
}

export async function readPickedValue(ctx: ResolvedContext, pick: SavedPick) {
  const row = { name: pick.name, value_hash: pick.value_hash, users: [], locations: [{
    project_id: pick.project_id, project_name: '', branch: pick.branch, protected: false, service: null,
  }] };
  const result = await resolveSecretValue(row, createLocationDecryptor(ctx.orgId, ctx.userId, ctx.serviceClient));
  if (result.status !== 'ok' || !result.value) return refuse(
    result.status === 'unavailable' && result.code === 'HASH_MISMATCH' ? 'SECRET_VALUE_MOVED' : 'VALUE_UNAVAILABLE',
  );
  return result.value;
}

// Direct sources have no connector attribution, provider calls or runner grant.
export async function directAdd(session: Session, scope: Scope, service: string, method: 'existing' | 'manual',
  deadline: number, context: () => Promise<ResolvedContext>) {
  const { binding, fields } = scope;
  const { flow: run, leased } = session;
  if (scope.mode !== 'add' || fields.length !== 1 || run.state.purpose !== 'add' ||
      run.state.projectId !== binding.project || run.state.orgId !== binding.organization ||
      run.state.userId !== binding.owner) return refuse();
  const request = run.state.writeRequest;
  if (request && (!session.contract || !openedForWrite(run.state) || request.action !== 'add' ||
      request.organization !== binding.organization || request.project !== binding.project ||
      request.branch !== binding.branch || request.instances[0] !== scope.id || request.hash !== scope.hash ||
      request.service !== service || !isDeepStrictEqual(request.fields, fields))) return refuse();
  const flow = interactiveFlow(run);
  const name = fields[0].variable;
  const valid = async () => isDeepStrictEqual(binding, (await location(activeConnectorDeployment().api, true)).binding)
    && Date.now() < deadline;
  const steps = [{ id: method, name: method === 'existing' ? 'Choose an existing value' : 'Enter a value' },
    { id: 'save', name: 'Review and save' }] as const;
  const sync = () => resolveFlowConflicts(flow, deadline, binding.branch, async () => {
    if (!await valid()) return false;
    if (request) await session.writeCheck(deadline);
    return true;
  }, true, undefined, steps, completed);
  const progress = async (index: 0 | 1, synced = false, done = false) => {
    if (session.contract) {
      if (done) return session.contract.finish();
      return index === 0 ? session.contract.panel(method === 'manual' ? 'secret.manual' : 'secret.existing', method)
        : session.contract.panel('mapping.confirm');
    }
    const goals = steps.map((step, i) => ({ ...step, status: i < index || done ? 'succeeded' : i === index ? 'started' : 'pending' }));
    await flow.send('turn', { v: 1, turn: { kind: 'goal', goal: goals[index],
      goals: [...completed, ...(synced ? [{ ...syncGoal, status: 'succeeded' }] : []), ...goals] } });
  };
  const snapshot = async () => {
    const ctx = await context();
    if (ctx.projectId !== binding.project || ctx.branch !== binding.branch || ctx.userId !== binding.owner ||
        ctx.orgId !== binding.organization || flow.state.pending || !(await valid())) return refuse();
    if (variableExists(ctx, name)) return refuse('VARIABLE_EXISTS');
    return ctx;
  };
  // Do not sync, resolve a pick or write anything while this question can restart.
  if (!(await valid())) return refuse();
  await progress(0);
  const n = flow.nextNumber;
  const id = method + '-' + n;
  const pending = { id, n, goal: method, fingerprint: id, kind: 'secret', fields: [{ name }] } as const;
  const elicitation = { kind: 'secret', fields: [{ name, service, exists: false }], reveal: false };
  await flow.send('turn', { v: 1, turn: { kind: 'question', id, goal: method, secret: true, restartable: true, elicitation } },
    state => ({ ...state, pending, secretSince: state.secretSince ?? new Date().toISOString() }));
  const event = await flow.next(deadline);
  checkSourceRestart(event, id);
  if (event.kind !== 'answer' || !event.secret || event.question.fingerprint !== id ||
      event.answer.turn !== id || !('values' in event.answer)) return decline();
  const { pick, values } = event.answer;
  if (method === 'existing' ? !pick || Object.keys(values).length : pick || !values[name]) return refuse();
  const synced = await sync();
  const initial = await snapshot();
  const project = initial.keep.project_name || 'Current project';
  const value = pick ? await readPickedValue(await snapshot(), pick) : values[name];
  await progress(1, synced);
  const review = async () => {
    if (!(await valid())) return refuse();
    const display = [project + ' / ' + binding.branch, name, pick ? 'Use Existing Value' : 'Manually Enter'].join('\n');
    if (!await confirm(flow, deadline, 'save', 'Add ' + name + ' to the ' + binding.branch + ' branch of ' + project + '?',
      display, 'Add variable', [binding, name, method, pick, id], undefined, undefined, 'save')) return decline();
  };
  if (request) {
    await review();
    await session.contract?.save();
  }
  const save = async (base: ResolvedContext) => {
    if (base.keep.project_name !== initial.keep.project_name || !(await valid())) return refuse();
    if (!request) {
      await review();
      await session.contract?.save();
    }
    await leased(async writer => {
      if (writer.state.pending) return refuse();
      const current = await snapshot();
      if (pick && await readPickedValue(current, pick) !== value) return refuse('SECRET_VALUE_MOVED');
      const seen = await checkedSnapshot(base, current, [name]);
      if (!await valid()) return refuse();
      if (request) await session.writeCheck(deadline);
      await writeAndSync(current, name, value, { push: true, seen });
    });
  };
  await withFreshSnapshot(initial, save, async () => {
    await sync();
    // The planned save already started. Resolve on that row without
    // rewinding to mapping or sending a second receipt for the same effect.
    if (!request) await progress(1, synced);
    return snapshot();
  });
  const saved = [name];
  const finish = async () => {
    await progress(1, synced, true);
    return run.end('succeeded', { saved, mode: 'add', method, project: { name: project }, branch: { name: binding.branch } });
  };
  return { ok: true, code: 'SAVED', mode: 'add', method, saved, ended: await finish().catch(() => false) };
}
