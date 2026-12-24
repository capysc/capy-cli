import { openedForWrite } from './writeRequest';
import { discoveryCode } from './discoveryFailure';
import type { PublicRequest } from './publicInputs';
import { isDeepStrictEqual } from 'node:util';
import type { ConversationState } from '../conversation/recovery';
import { pairingPanel, type FlowPlan, type Panel } from './flowContract';
import { beginFlow } from './flowProgress';
import type { leasedFlow } from './leasedFlow';
import type { planAgent } from './planAgent';

type Flow = ReturnType<typeof leasedFlow>['flow'];
type Agent = Awaited<ReturnType<ReturnType<typeof planAgent>['prepare']>>;
type Cursor = ReturnType<typeof beginFlow>;
type Source = 'manual' | 'existing' | 'connector';
type Row = Readonly<Record<string, unknown>>;
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const refuse = (): never => { throw Error('INVALID_FLOW_PROGRESS'); };
export class StoppedBeforeEffect extends Error {}
export type ContractSession = ReturnType<typeof bindPlan>;

// The sealed goals are the cursor. All writes still go through the existing
// lease, including checking the expected sequence and pending question.
export function bindPlan(raw: Flow, plan: FlowPlan, emit: Agent['emit'], suggest: Agent['suggest']) {
  const id = raw.state.id;
  const first = beginFlow(plan);
  const current = (state: ConversationState) => {
    const cursor = state.goals.reduce((position, goal, i) => {
      if (goal.id !== plan.steps[i]?.id || goal.name !== plan.steps[i].title) return refuse();
      return goal.status === 'pending' || goal.status === 'started' ? position : position.advance(goal.status);
    }, first);
    if (!isDeepStrictEqual(cursor.turn.goals, state.goals.map(({ id, name, status }) => ({ id, name, status }))))
      return refuse();
    return cursor;
  };
  const check = (state: ConversationState, before: ConversationState) => {
    if (state.id !== id || !state.pagePub || state.pending || state.sent !== before.sent ||
        !isDeepStrictEqual(state.goals, before.goals) ||
        state.purpose !== (plan.action === 'edit' || plan.action === 'rotate' ? 'edit' : 'add')) refuse();
  };
  const publish = async (before: ConversationState, next: Cursor) => {
    const { turn } = next;
    const sent = await raw.send('turn', { v: 1, turn }, state => {
      check(state, before);
      return { ...state, goals: turn.goals };
    });
    const last = before.goals.find(g => g.status === 'started');
    const completed = last && last.id !== turn.goal.id ? turn.goals.find(g => g.id === last.id) : undefined;
    emit({ step: turn.goal.id, status: turn.goal.status, turn: sent, conversation: id,
      checklist: turn.goals.map(g => ({id:g.id, title:g.name, status:g.status})),
      ...(completed ? { previous: { step: completed.id, status: completed.status } } : {}),
      inputs: plan.steps.find(s => s.id === turn.goal.id)?.inputs });
  };
  const start = async () => {
    const before = raw.state;
    if (before.sent !== 1 || before.goals.length) return refuse();
    await publish(before, first);
  };
  const move = async (target: number, skip = false): Promise<void> => {
    const before = raw.state;
    const cursor = current(before);
    const index = plan.steps.findIndex(s => s.id === cursor.turn.goal.id);
    if (target < index || target >= plan.steps.length || cursor.turn.goal.status !== 'started' || before.pending)
      return refuse();
    if (target === index) return;
    await publish(before, cursor.advance(skip ? 'skipped' : 'succeeded'));
    return move(target, true);
  };
  const panel = async (name: Panel | 'secret.manual' | 'secret.existing', source: Source = 'connector') => {
    const target = plan.steps.findIndex(s => 'panels' in s ? s.panels.some(p => p === name) : s.bySource[source] === name);
    await move(target);
    if (!current(raw.state).accepts(name, source)) refuse();
  };
  const access = async () => {
    const step = plan.steps.find(s => s.id === 'connector') ?? refuse();
    return panel('bySource' in step ? step.bySource.connector : step.panels[0]);
  };
  const save = () => move(plan.steps.length - 1);
  const finish = async () => {
    const before = raw.state;
    const cursor = current(before);
    if (cursor.turn.goal.id !== 'save') return refuse();
    await publish(before, cursor.advance('succeeded'));
  };
  const candidate = async (field: string, account: string, deadline: number, eligible: (value: string) => boolean,
    input: PublicRequest) => {
    const before = raw.state;
    const step = current(before).turn.goal.id;
    check(before, before);
    const result = await suggest(step, before.sent + 1, field, account, deadline, eligible, input);
    check(raw.state, before);
    return result;
  };
  // Keep the existing role for secret controls, fresh unlock and review checks.
  // A distinct timeline ID only groups that checked question in the accepted plan.
  const interaction = (turn: Row, cursor: Cursor) => {
    const role = turn.goal;
    if (turn.kind === 'connector-version') return 'connector.review';
    if (turn.kind === 'connector-configuration') return 'configuration.confirm';
    if (turn.kind === 'provider-auth') return turn.protocol === 'oauth-pkce' ? 'access.oauth-pkce' : pairingPanel(plan);
    if (turn.kind !== 'question' || !row(turn.elicitation)) return refuse();
    if (role === 'sync') return 'sync';
    if (role === 'value-source') return 'ValueSourceList';
    if (role === 'manual' || role === 'existing') return role === 'manual' ? 'secret.manual' : 'secret.existing';
    if (role === 'find') return turn.connectorChoices ? 'connector.select' : 'connector.review';
    if (role === 'connector') return turn.secret ? 'access.guided' : 'access';
    if (role === 'discover') return turn.elicitation.kind === 'form' ? 'select' : 'requirements.confirm';
    if (role === 'save') return 'mapping.confirm';
    if (role === 'refine') return turn.elicitation.kind === 'form' ? 'text'
      : turn.connector || !cursor.accepts('issue.confirm') ? 'mapping.confirm' : 'issue.confirm';
    return refuse();
  };
  const flow: Flow = {
    get state() { return raw.state; },
    get nextNumber() { return raw.nextNumber; },
    next: async until => {
      const before = raw.state;
      const event = await raw.next(until);
      if (event.kind === 'ended' && event.declined) {
        emit({ event: 'receipt', status: 'cancelled', step: current(before).turn.goal.id, turn: before.sent });
        throw new StoppedBeforeEffect();
      }
      if (event.kind === 'answer' && !('effect' in event.answer)) emit({ status: 'answered', step: current(raw.state).turn.goal.id, turn: raw.state.sent });
      return event;
    },
    update: change => raw.update(change),
    end: async (...args) => {
      const state = raw.state;
      if (args[0] === 'succeeded' && current(state).turn.goal.status !== 'succeeded') return refuse();
      const ended = await raw.end(...args);
      const receipt: unknown = args[1];
      const names = Object.values(plan.bind);
      const saved = ended && args[0] === 'succeeded' && row(receipt) && Array.isArray(receipt.saved)
        ? receipt.saved.filter((v): v is string => typeof v === 'string' && names.includes(v)) : undefined;
      const code = ended && args[0] === 'failed' ? discoveryCode(args[2]) : undefined;
      emit({ event: 'receipt', ...(code ? { code } : {}), status: ended ? args[0] : 'unconfirmed', step: current(state).turn.goal.id,
        turn: state.sent, ...(saved ? { saved } : {}) });
      return ended;
    },
    send: async (kind, body, change) => {
      if (kind !== 'turn' || !row(body) || !row(body.turn)) return refuse();
      const before = raw.state;
      const cursor = current(before);
      const step = cursor.turn.goal.id;
      const t = body.turn;
      if (t.kind === 'goal') {
        // Legacy checklist broadcasts have no authority here. Keep the private
        // runner handoff marker on the active row, never on the public wire.
        if (!change && !(row(t.goal) && t.goal.working)) return before.sent;
        const { goal, goals } = cursor.turn;
        const working = row(t.goal) && typeof t.goal.working === 'string' ? t.goal.working : undefined;
        const progress = { kind: 'goal', flowContract: 1, goal: { ...goal, ...(working ? { working } : {}) }, goals };
        return raw.send(kind, { v: 1, turn: progress }, state => {
          check(state, before);
          if (!change) return state;
          const marker = change(state).goals.find(g => g.code === 'RUNNER_AUTHORIZATION_REQUIRED');
          return { ...state, goals: goals.map(g => g.id === step && marker
            ? { ...g, code: marker.code, result: marker.result } : g) };
        });
      }
      if (t.kind === 'display') return raw.send(kind, body, change);
      const name = interaction(t, cursor);
      const source = t.goal === 'existing' || t.goal === 'manual' ? t.goal : 'connector';
      if (name === 'access' ? step !== 'connector' : name !== 'sync' && !cursor.accepts(name, source)) return refuse();
      const sent = await raw.send(kind, { ...body, flowStep: step }, state => {
        check(state, before);
        const next = change?.(state);
        if (!next?.pending || next.pending.n !== state.sent + 1 || next.pending.id !== t.id) return refuse();
        if (body.effect !== next.pending.effect || (body.effect && !openedForWrite(state)))
          return refuse();
        return next;
      });
      if (!body.effect) emit({ step, status: 'waiting', panel: name, turn: sent, deadline: Date.parse(before.endsAt) });
      return sent;
    },
  };
  return { flow, start, panel, access, save, finish, candidate };
}
