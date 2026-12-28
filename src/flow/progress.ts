import type { Goal } from '../conversation/protocol';
import type { FlowStep } from './plan';

export enum StepRefusal {
  Unknown = 'UNKNOWN_STEP',
  Passed = 'STEP_ALREADY_PASSED',
  NotDone = 'STEP_NOT_DONE',
}
export class StepRefused extends Error {
  constructor(readonly code: StepRefusal) { super(code); this.name = 'StepRefused'; }
}
const refuse = (code: StepRefusal): never => { throw new StepRefused(code); };

export const pending = (steps: readonly FlowStep[]): readonly Goal[] =>
  steps.map(({ id, title }) => ({ id, name: title, status: 'pending' }));

/**
 * Capy started an action for this step. Steps only move forward. The step before becomes `left`: failed when its last
 * request failed, skipped when the person gave the value instead. One Capy never acted on becomes skipped, so a tick
 * always means Capy did something.
 */
export type Left = 'succeeded' | 'failed' | 'skipped';
export function enter(goals: readonly Goal[], id: string, left: Left = 'succeeded'): readonly Goal[] {
  const target = goals.findIndex(g => g.id === id);
  if (target < 0) return refuse(StepRefusal.Unknown);
  if (goals[target].status !== 'pending' && goals[target].status !== 'started') return refuse(StepRefusal.Passed);
  return goals.map((g, i): Goal => {
    if (i === target) return { ...g, status: 'started' };
    if (i > target) return g;
    if (g.status === 'started') return { ...g, status: left };
    return g.status === 'pending' ? { ...g, status: 'skipped' } : g;
  });
}

/** What the agent says a step found. It moves nothing, and only a step Capy acted on can have one. */
export function found(goals: readonly Goal[], id: string, result: Readonly<Record<string, string>>): readonly Goal[] {
  const target = goals.find(g => g.id === id) ?? refuse(StepRefusal.Unknown);
  return target.status === 'started' || target.status === 'succeeded' ? goals.map(g => g === target ? { ...g, result } : g) : refuse(StepRefusal.NotDone);
}

/** Whether the last request on a step was refused or failed. It is told without the provider's own words. */
export function tried(goals: readonly Goal[], id: string, worked: boolean): readonly Goal[] {
  const target = goals.find(g => g.id === id);
  if (!target || worked === !target.refused) return goals;
  const { refused: _before, ...goal } = target;
  return goals.map(g => g === target ? { ...goal, ...(worked ? {} : { refused: true as const }) } : g);
}

/** The flow ended. The step in progress takes the flow's outcome. */
export const close = (goals: readonly Goal[], outcome: 'succeeded' | 'failed' | 'cancelled'): readonly Goal[] =>
  goals.map((g): Goal => {
    if (g.status === 'started') return { ...g, status: outcome };
    return g.status === 'pending' && outcome === 'succeeded' ? { ...g, status: 'skipped' } : g;
  });
