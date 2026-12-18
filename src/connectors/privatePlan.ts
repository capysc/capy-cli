import { createHash } from 'node:crypto';

// A generated plan can select one pre-authorized source and one destination.
// It has no way to supply code, argv, an origin, a path or a credential.
export type Intent = Readonly<{
  id: string;
  version: number;
  service: string;
  templateRevision: string;
  owner: string;
  organization: string;
  project: string;
  branch: string;
  source: string;
  field: string;
  variable: string;
  constraints: Readonly<{ testOnly?: boolean }>;
  preferences: Readonly<{ preferCli?: boolean }>;
}>;
type Binding = Pick<Intent,'owner'|'organization'|'project'|'branch'|'service'|'source'|'field'|'variable'>;
export type Plan = Intent & Readonly<{ connector: 1; operation: 'read' }>;
export type Review = Readonly<{
  id: string;
  version: number;
  hash: string;
  plan: Plan;
}>;
type Decision = Readonly<{
  id: string;
  version: number;
  hash: string;
  status: 'draft'|'approved'|'revoked';
}>;
export type PrivateRuntime = Readonly<{
  // Obtained from authenticated state, independently of the agent's spec.
  binding: Binding;
  // Both source and sink must be isolated by the trusted host.
  isolation: 'test' | 'unrestricted' | 'unknown';
  decision: (review: Review) => Promise<Decision | null>;
  // An opaque host capability owns the private pipe and checks scope at use.
  transfer: (review: Review) => Promise<'saved'|'signed_out'|'refused'|'needs_sync'|'declined'>;
}>;

const only = (value: unknown, keys: readonly string[]) =>
  !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(k => keys.includes(k));

const bindingKeys = ['owner','organization','project','branch','service','source','field','variable'] as const;
const fields = [...bindingKeys,'id','version','templateRevision','constraints','preferences'];
const valid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(value);

export function generate(intent: Intent): Plan {
  if (!only(intent, fields) || ![...bindingKeys,'id','templateRevision'].every(k => valid(intent[k as keyof Intent]))
    || !Number.isSafeInteger(intent.version) || intent.version < 1 || !/^[A-Z_][A-Z0-9_]*$/.test(intent.variable)
    || !only(intent.constraints,['testOnly']) || !only(intent.preferences,['preferCli'])
    || ![...Object.values(intent.constraints),...Object.values(intent.preferences)].every(v => typeof v === 'boolean')) {
    throw new Error('SPEC_INVALID');
  }
  return {
    connector: 1, operation: 'read', id: intent.id, version: intent.version, service: intent.service,
    templateRevision: intent.templateRevision, owner: intent.owner, organization: intent.organization,
    project: intent.project, branch: intent.branch, source: intent.source, field: intent.field,
    variable: intent.variable, constraints: {...intent.constraints}, preferences: {...intent.preferences},
  };
}

export function review(spec: Plan, binding: Binding, isolation: PrivateRuntime['isolation']): Review {
  const { connector, operation, ...intent } = spec;
  if (connector !== 1 || operation !== 'read') throw new Error('CONNECTOR_OPERATION_UNSUPPORTED');
  const plan = generate(intent);
  if (bindingKeys.some(k => plan[k] !== binding[k]) ||
      (isolation !== 'test' && (isolation !== 'unrestricted' || plan.constraints.testOnly === true))) {
    throw new Error('SCOPE_UNAVAILABLE');
  }
  const hash = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  return { id: plan.id, version: plan.version, hash, plan };
}

export async function execute(spec: Plan, runtime: PrivateRuntime) {
  try {
    const candidate = review(spec, runtime.binding, runtime.isolation);
    const decision = await runtime.decision(candidate);
    if (!decision || decision.status !== 'approved') return 'APPROVAL_REQUIRED';
    if (decision.id !== candidate.id || decision.version !== candidate.version || decision.hash !== candidate.hash) return 'SPEC_CHANGED';
    const result = await runtime.transfer(candidate);
    if (result === 'needs_sync') return 'SYNC_REQUIRED';
    if (result === 'declined') return 'DECLINED';
    return result === 'saved' ? 'SAVED' : result === 'signed_out' ? 'SIGN_IN_REQUIRED' : 'TRANSFER_REFUSED';
  } catch { return 'TRANSFER_REFUSED'; }
}
