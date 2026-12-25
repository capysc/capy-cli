import type { Goal } from '../conversation/protocol';
import type { FlowStep } from './plan';

export enum StepRefusal {
  Unknown = 'UNKNOWN_STEP',
  Passed = 'STEP_ALREADY_PASSED',
}
export class StepRefused extends Error {
  constructor(readonly code: StepRefusal) { super(code); this.name = 'StepRefused'; }
}
const refuse = (code: StepRefusal): never => { throw new StepRefused(code); };

export const pending = (steps: readonly FlowStep[]): readonly Goal[] =>
  steps.map(({ id, title }) => ({ id, name: title, status: 'pending' }));

/**
 * Capy started an action for this step. Steps only move forward. The step before becomes succeeded, or failed when its
 * last request `failed`. One Capy never acted on becomes skipped, so a tick always means Capy did something.
 */
export function enter(goals: readonly Goal[], id: string, failed = false): readonly Goal[] {
  const target = goals.findIndex(g => g.id === id);
  if (target < 0) return refuse(StepRefusal.Unknown);
  if (goals[target].status !== 'pending' && goals[target].status !== 'started') return refuse(StepRefusal.Passed);
  return goals.map((g, i): Goal => {
    if (i === target) return { ...g, status: 'started' };
    if (i > target) return g;
    if (g.status === 'started') return { ...g, status: failed ? 'failed' : 'succeeded' };
    return g.status === 'pending' ? { ...g, status: 'skipped' } : g;
  });
}

/** The flow ended. The step in progress takes the flow's outcome. */
export const close = (goals: readonly Goal[], outcome: 'succeeded' | 'failed' | 'cancelled'): readonly Goal[] =>
  goals.map((g): Goal => {
    if (g.status === 'started') return { ...g, status: outcome };
    return g.status === 'pending' && outcome === 'succeeded' ? { ...g, status: 'skipped' } : g;
  });
