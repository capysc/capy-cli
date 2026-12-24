import { profiles } from './transportProfiles';
import { digest, parsePortable } from '../../../src/portable/definition';
import { validateAddPlan } from '../../../src/portable/flowContract';
import { testData } from '../../connectorTestData';
import type { FlowPlan } from '../../../src/portable/flowContract';
import { printPlan, printShop, studio, previewPlan } from './transportExamples';
const guided = testData<FlowPlan>('plan-guided.json');
const guidedSpec = testData<Definition>('plan-guided-spec.json');

// Same capability shapes as the three Add examples. No installed tools or grants.
type Definition = Readonly<{ operations: readonly Readonly<{ id: string; access: readonly string[] }>[] }>;
export function fixtureRelease(spec: Definition) {
  const text = JSON.stringify(spec);
  const implementations = spec.operations.flatMap(op => op.access.map(access => ({
    operation: op.id, access, handler: { kind: 'script', path: 'ops/check.mjs' },
  })));
  const bundle = { spec, generated: { by: 'agent', spec_sha256: digest(text) }, implementations };
  return parsePortable(JSON.stringify({ bundle, scripts: { 'ops/check.mjs': 'throw Error("must never execute")' } }), text);
}
const fixture = <P extends FlowPlan>(plan: P, spec: Definition) => {
  const release = fixtureRelease(spec);
  const map = Object.entries(plan.bind).map(([field, variable]) => field + '=' + variable);
  return { plan, release, map, validate: (raw: unknown) => validateAddPlan(raw, release, release.hash, map, profiles) };
};
export const examples = [fixture(guided, guidedSpec), fixture(printPlan, printShop), fixture(previewPlan, studio)] as const;
