import type { Goal, Turn } from '../conversation/protocol';
import type { FlowPlan } from './flowContract';

type Progress = Extract<Turn, { kind: 'goal' }> & Readonly<{ flowContract: 1 }>;
type Outcome = Exclude<Goal['status'], 'pending' | 'started'>;
type Cursor = Readonly<{
  turn: Progress;
  accepts: (panel: string, source?: 'connector' | 'existing' | 'manual') => boolean;
  advance: (outcome: Outcome) => Cursor;
}>;
const refused = (): never => { throw Error('INVALID_FLOW_PROGRESS'); };

// Only existing runner outcomes move this cursor. It has no provider or write authority.
export function beginFlow(plan: FlowPlan) {
  const at = (index: number, goals: readonly Goal[]): Cursor => {
    const goal = goals[index] ?? refused();
    const turn: Progress = { kind: 'goal', flowContract: 1, goal, goals,
      ...(index === 0 && goal.status === 'started' ? { flowPlan: plan } : {}) };
    const step = plan.steps[index];
    const accepts = (panel: string, source?: 'connector' | 'existing' | 'manual') =>
      goal.status === 'started' && ('bySource' in step
        ? source !== undefined && Object.hasOwn(step.bySource, source) && step.bySource[source] === panel
        : step.panels.some(p => p === panel));
    const advance = (outcome: Outcome): Cursor => {
      if (goal.status !== 'started' || !['succeeded', 'skipped', 'failed', 'cancelled'].includes(outcome) ||
          (outcome === 'skipped' && (goal.id === 'save' || 'bySource' in step ||
            step.panels.includes('ValueSourceList') || step.panels.includes('mapping.confirm')))) return refused();
      const next = (outcome === 'succeeded' || outcome === 'skipped') && index + 1 < goals.length ? index + 1 : index;
      return at(next, Object.freeze(goals.map((item, i) => i === index ? Object.freeze({ ...item, status: outcome })
        : i === next ? Object.freeze({ ...item, status: 'started' as const }) : item)));
    };
    return { turn: Object.freeze(turn), accepts, advance } as const;
  };
  return at(0, Object.freeze(plan.steps.map(({ id, title }, i) =>
    Object.freeze({ id, name: title, status: i === 0 ? 'started' as const : 'pending' as const }))));
}
