import { profiles } from './transportProfiles';
import { digest, parsePortable } from '../../../src/portable/definition';
import { validateAddPlan } from '../../../src/portable/flowContract';
import guided from './plan-guided.json';
import resend from './plan-resend.json';
import supabase from './plan-supabase.json';
import guidedSpec from './plan-guided-spec.json';
import resendSpec from './plan-resend-spec.json';
import supabaseSpec from './plan-supabase-spec.json';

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
const fixture = <P extends typeof guided | typeof resend | typeof supabase>(plan: P, spec: Definition) => {
  const release = fixtureRelease(spec);
  const map = Object.entries(plan.bind).map(([field, variable]) => field + '=' + variable);
  return { plan, release, map, validate: (raw: unknown) => validateAddPlan(raw, release, release.hash, map, profiles) };
};
export const examples = [fixture(guided, guidedSpec), fixture(resend, resendSpec), fixture(supabase, supabaseSpec)] as const;
