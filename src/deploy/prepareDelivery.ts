/** The steps of a delivery that come before its first write, for any platform that keeps its variables in one text. */
import type { DeployContext, DeployResult, DeployStep, TargetConfig } from './adapter';
import { planTargetDelivery, targetConflictsOf, type TargetPlan } from './envBlock';
import { ERROR_CODES } from '../types/index';

/**
 * `config.vars` resolved against the decrypted branch `env` — the plain
 * values a delivery writes. Shared so
 * "a selected var is missing from this branch" is one failure mode, not two.
 */
export function deliveredValuesFor(
  config: TargetConfig,
  env: Record<string, string>,
): { ok: true; values: ReadonlyArray<{ name: string; value: string }> } | { ok: false; missing: readonly string[] } {
  const missing = config.vars.filter((name) => !(name in env));
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, values: config.vars.map((name) => ({ name, value: env[name] })) };
}

/**
 * What a delivery into one shared text does with its target conflicts (CAP-717), once the service's env was freshly read:
 * `stop` a result that ends the delivery with nothing written (an unanswered conflict, a dry run, or nothing
 * left to write), or `write` the plan with the `ManagedMergeOptions` to merge it with.
 */
export type Prepared =
  | { readonly kind: 'stop'; readonly result: (steps: readonly DeployStep[], label: string) => DeployResult }
  | {
      readonly kind: 'write';
      readonly deliver: ReadonlyArray<{ name: string; value: string }>;
      readonly skipped: readonly string[];
      readonly merge: { readonly keep?: (name: string) => boolean };
    };

export function prepareDelivery(
  config: TargetConfig,
  ctx: DeployContext,
  currentEnv: string | null,
  values: ReadonlyArray<{ name: string; value: string }>,
  withWarnings: (r: DeployResult) => DeployResult,
): Prepared {
  const plan: TargetPlan = planTargetDelivery(currentEnv, values, ctx.targetCheck);
  // A dry run (with a `targetCheck`) is the preview: everything found, nothing written, nothing refused.
  if (ctx.dryRun) {
    return {
      kind: 'stop',
      result: (steps, label) =>
        withWarnings({
          ok: true,
          steps: [...steps, { label, status: 'skip', detail: 'dry-run' }],
          conflicts: targetConflictsOf(config.name, plan.found),
          skipped: plan.kind === 'clear' ? plan.skipped : [],
        }),
    };
  }
  if (plan.kind === 'conflict') {
    return {
      kind: 'stop',
      result: (steps, label) =>
        withWarnings({
          ok: false,
          // COPY-FLAG: minimal wording; the names are in `conflicts`.
          steps: [...steps, { label, status: 'fail', detail: 'the service changed since Capy last delivered', code: ERROR_CODES.SECRETS_CONFLICT }],
          conflicts: targetConflictsOf(config.name, plan.found),
        }),
    };
  }
  const keepOthers = ctx.keepOtherManaged === true;
  if (plan.deliver.length === 0 && (keepOthers || plan.skipped.length > 0)) {
    return {
      kind: 'stop',
      result: (steps, label) =>
        withWarnings({
          ok: true,
          // COPY-FLAG: minimal wording.
          steps: [...steps, { label, status: 'skip', detail: 'nothing to write: the values on the service were kept' }],
          skipped: plan.skipped,
        }),
    };
  }
  return {
    kind: 'write',
    deliver: plan.deliver,
    skipped: plan.skipped,
    merge: keepOthers || plan.skipped.length > 0 ? { keep: (name: string) => keepOthers || plan.skipped.includes(name) } : {},
  };
}
