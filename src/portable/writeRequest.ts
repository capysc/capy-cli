import { isDeepStrictEqual } from 'node:util';
import type { ConversationState } from '../conversation/recovery';
import type { Selection } from './configuration';
import type { Scope } from './localTool';
import type { Spec } from './definition';
import type { FlowPlan } from './flowContract';

type Issue = Readonly<{ operation: string; field: string; scopes: readonly string[] }>;
export type WriteRequest = Readonly<{
  v: 1;
  action: 'add' | 'edit';
  organization: string;
  project: string;
  branch: string;
  service: string;
  connector: string;
  hash: string;
  instances: readonly string[];
  create: boolean;
  draft: boolean;
  configure: boolean;
  fields: Scope['fields'];
  issue: Issue | null;
  revision: number;
  configuration: Selection['configuration'];
  intentRevision: number | null;
}>;

// These facts are pinned only after the sealed hello, its digest and the
// transport authentication tag have all been verified for this conversation.
export const openedForWrite = (state: ConversationState) =>
  !!state.writeRequest && !!state.pagePub &&
  (state.unlock === 'fresh' || state.unlock === 'remembered') &&
  (state.protection === 'passkey' || state.protection === 'passphrase');

const refuse = (): never => { throw Error('SCOPE_CHANGED'); };

// Only the validated operation and pinned release define the effects. A row
// title, current grant, discovery reply or later input cannot add an issuer.
export function requestedIssue(spec: Spec, fields: Scope['fields'], access: readonly string[]): Issue | null {
  const issuers = spec.operations.filter(op => op.verb === 'mint' &&
    op.access.some(id => access.includes(id)) && fields.some(pair => op.fields.includes(pair.field)));
  if (!issuers.length) return null;
  const [op] = issuers;
  if (issuers.length !== 1 || op.fields.length !== 1 ||
      !spec.fields.some(f => f.field === op.fields[0] && f.type === 'secret' && f.exposure === 'server'))
    return refuse();
  return { operation: op.id, field: op.fields[0], scopes: op.scopes };
}

type RequestInput = Readonly<{
  scope: Scope;
  plan: FlowPlan;
  spec: Spec;
  access: readonly string[];
  alternatives: readonly string[];
  createNew: boolean;
}> & (Readonly<{ selection: Selection }> | Readonly<{ intentRevision: number }>);

export function writeRequest(input: RequestInput): WriteRequest {
  const { scope, plan, spec, access } = input;
  const { mode, binding, id, hash, fields } = scope;
  const { organization, project, branch } = binding;
  const panels = plan.steps.flatMap(step => 'panels' in step ? step.panels : [step.bySource.connector]);
  const draft = 'intentRevision' in input;
  const selection = draft ? { revision: 0, configuration: null } : input.selection;
  const create = mode === 'add' && !!selection.configuration && input.createNew;
  const issue = requestedIssue(spec, fields, access);
  if (mode === 'configure' || (plan.action ?? 'add') !== mode || !access.length ||
      plan.connector !== spec.id + '@' + spec.version || scope.version !== spec.version ||
      !isDeepStrictEqual(plan.bind, Object.fromEntries(fields.map(pair => [pair.field, pair.variable]))) ||
      (mode === 'edit' && (issue || draft || input.alternatives.length || input.createNew)) ||
      panels.includes('issue.confirm') !== !!issue || !panels.includes('mapping.confirm')) return refuse();
  return {
    v: 1, action: mode, organization, project, branch, service: spec.service,
    connector: plan.connector, hash, instances: [id, ...(selection.configuration ? input.alternatives : [])],
    create, draft, configure: panels.includes('configuration.confirm') && (!selection.configuration || create),
    fields, issue, revision: selection.revision, configuration: selection.configuration,
    intentRevision: draft ? input.intentRevision : null,
  };
}

export function checkIssuer(request: WriteRequest, spec: Spec, access: string, scopes: readonly string[]) {
  const issue = requestedIssue(spec, request.fields, [access]);
  if (request.action !== 'add' || !issue || !isDeepStrictEqual(issue, request.issue) ||
      !isDeepStrictEqual(scopes, issue.scopes)) refuse();
}
