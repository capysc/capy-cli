import { oauthRoute, supportsReplacement } from './oauthCapability';
import { terminalRoute, terminalProfile } from './terminalCapability';
import { installed, type Profiles } from './transportPolicy';
import { isPublicResource, publicResources } from './publicInputs';
import { runnerCoverage } from './coverage';
import type { Portable } from './exercise';
import { guidedRoute } from './guidedEntry';
import { mappings } from './mappings';
import { scrub } from '../utils/scrub';
import { exerciseSource, readPlanText } from './package';

type Alias = `access.${string}`;
const alias = (x: unknown): x is Alias => typeof x === 'string' && /^access\.[a-z][a-z0-9_-]*$/.test(x) &&
  !['access.guided','access.tool-login','access.oauth-pkce'].includes(x);
const aliases = installed.flatMap(p => p.protocol === 'terminal-pairing' && alias(p.legacy?.panel) ? [p.legacy.panel] : []);
const panels = [
  'ValueSourceList', 'connector.select', 'connector.review', 'access.guided', 'access.oauth-pkce',
  'access.tool-login', ...aliases, 'select', 'requirements.confirm', 'configuration.confirm', 'text',
  'issue.confirm', 'mapping.confirm',
] as const;
export type Panel = typeof panels[number];
// Machine-readable discovery for the originating agent. This lists controls
// and authority boundaries, never a generated timeline or provider workflow.
export const flowContract = {
  version: 1, actions: ['add', 'edit'], panels,
  format: 'Public JSON. Supply version, action, connector (id@version), bind (field to variable), and steps. Each step has id, title, panels or bySource, and optional public inputs. Never include answers, URLs or credentials.',
  roles: {
    'value-source': ['ValueSourceList'], find: ['connector.select', 'connector.review'],
    connector: ['access.guided', 'access.oauth-pkce', 'access.tool-login'],
    discover: ['select', 'requirements.confirm', 'configuration.confirm'],
    refine: ['mapping.confirm'], save: [],
  },
  source: 'Single server-secret Add starts with value-source. Set bySource on connector with connector equal to the approved access panel, manual equal to secret.manual and existing equal to secret.existing. The user chooses.',
  authorization: 'For planned Add and Edit the authenticated Keep transport authorizes only the requested mappings, necessary connector and source saves, and any planned Add issuance. Keep still asks for choices and sign-in. Portable rotation and standalone configuration are unavailable in this release. They require separate authorization.',
  publicResources,
  dynamicRoles: { text: 'requested email field ID', 'issue.confirm': 'requested mint operation ID' },
  inputs: 'Declare only the discover resource on select or the requested email field on text. Place text and issue.confirm after discovery and before mapping review. The approved connector validates proposed inputs against the selected resource before review. Finish with save. Keep all IDs and titles stable.',
  agent: {
    transport: 'Node capy --plan-agent-fd N. Pass an inherited duplex socket numbered 3 or above. Use newline-delimited JSON. --plan-events mirrors public events on stderr. Never use stdin for suggestions.',
    prefill: 'Prepare eligible references using your authorized context before launch. Answer prefill once within 3 seconds. Never choose a source, account, environment, conflict or consent.',
    input: 'On input use your own authorized tools and reasoning. Match the requested field, account and optional parent exactly. Answer by deadline or defer with an empty candidates array. Never send credentials.',
    reply: { run: 'echo run', request: 'echo request', candidates: [{ field: 'input name', account: 'provider account ID',
      parent: 'only if dependent, selected resource ID', value: 'eligible public reference or requested email' }] },
  },
} as const;
type SourcePanels = Readonly<{
  connector: 'access.guided' | 'access.oauth-pkce';
  manual: 'secret.manual';
  existing: 'secret.existing';
}>;
type Step = Readonly<{ id: string; title: string; inputs?: readonly string[] }> &
  (Readonly<{ panels: readonly Panel[] }> | Readonly<{ bySource: SourcePanels }>);
export type FlowPlan = Readonly<{
  version: 1;
  action?: 'add' | 'edit' | 'rotate';
  connector: string;
  bind: Readonly<Record<string, string>>;
  steps: readonly Step[];
}>;
type Issue = Readonly<{ code: string; path: string; expected?: Panel }>;
type Result = Readonly<{ ok: true; plan: FlowPlan }> | (Readonly<{ ok: false }> & Issue);
type Row = Readonly<Record<string, unknown>>;
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const only = (x: Row, keys: readonly string[]) => Object.keys(x).every(k => keys.includes(k));
const distinct = (xs: readonly unknown[]) => new Set(xs).size === xs.length;
const invalid = (code: string, path: string, expected?: Panel) =>
  ({ ok: false, code, path, ...(expected ? { expected } : {}) } as const);
const panel = (x: unknown): x is Panel => panels.some(p => p === x) || alias(x);
const routes = (x: unknown): x is SourcePanels => row(x) && only(x, ['connector', 'manual', 'existing']) &&
  (x.connector === 'access.guided' || x.connector === 'access.oauth-pkce') &&
  x.manual === 'secret.manual' && x.existing === 'secret.existing';
const has = (s: Step, p: Panel) => 'panels' in s ? s.panels.includes(p) : s.bySource.connector === p;

// Count object members in the valid JSON token stream before and after parsing.
// A repeated name (including an escaped spelling) would silently disappear.
export function parsePlanText(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const members = (json: string) => Array.from(json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g))
    .filter(match => match[1]).length;
  if (members(text) !== members(JSON.stringify(value))) throw Error('DUPLICATE_PLAN_MEMBER');
  return value;
}

function parseStep(x: unknown): Step | undefined {
  if (!row(x) || !only(x, ['id', 'title', 'panels', 'bySource', 'inputs']) ||
      typeof x.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(x.id) || ['pair', 'sync', 'conflict', 'constructor', 'prototype'].includes(x.id) || scrub(x.id) !== x.id ||
      typeof x.title !== 'string' || !x.title || x.title.length > 200 || x.title !== x.title.trim() ||
      scrub(x.title) !== x.title || /(?:https?:\/\/|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})/iu.test(x.title) ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(x.title)) return;
  const inputs = x.inputs ?? [];
  if (x.inputs === null || !Array.isArray(inputs) || !inputs.every(v => typeof v === 'string') || !distinct(inputs)) return;
  const base = { id: x.id, title: x.title, ...(inputs.length ? { inputs: Object.freeze([...inputs]) } : {}) };
  if ('bySource' in x) return !('panels' in x) && routes(x.bySource)
    ? Object.freeze({ ...base, bySource: Object.freeze({ ...x.bySource }) }) : undefined;
  if (!Array.isArray(x.panels) || !x.panels.every(panel) || !distinct(x.panels)) return;
  return Object.freeze({ ...base, panels: Object.freeze([...x.panels]) });
}

// Validate the intersection of one executable route, the independent request
// and the supplied interactions. Never import the connector or probe a session.
const roles: Readonly<Partial<Record<Panel, string>>> = {
  ValueSourceList: 'value-source', 'connector.select': 'find', 'connector.review': 'find',
  'access.guided': 'connector', 'access.oauth-pkce': 'connector', 'access.tool-login': 'connector',
  select: 'discover', 'requirements.confirm': 'discover', 'configuration.confirm': 'discover',
  'mapping.confirm': 'refine',
};

// Keep accepted full plans immutable, including the old pairing control.
export function pairingPanel(plan: Partial<Pick<FlowPlan, 'steps'>>) {
  return plan.steps?.flatMap(step => 'panels' in step ? step.panels : []).find(alias) ?? 'access.tool-login';
}

function requirements(plan: Pick<FlowPlan, 'action'|'bind'> & Partial<Pick<FlowPlan, 'steps'>>, release: Portable, access: Portable['spec']['access'][number], profiles: Profiles = installed) {
  const { spec } = release;
  const ops = spec.operations.filter(op => op.access.includes(access.id));
  const requested = (f: string) => Object.hasOwn(plan.bind, f);
  const guided = guidedRoute(release, access.id);
  const authorization = oauthRoute(spec, access.id, profiles);
  const oauth = access.method === 'api' && access.auth === 'tool_login' && !!access.tool;
  const transport = terminalRoute(spec, access.id, profiles);
  const pairing = terminalProfile(spec, access.id, profiles);
  const selected = pairingPanel(plan);
  const panel = transport === 'legacy' && pairing?.legacy?.panel === selected ? selected : 'access.tool-login';
  if (transport === 'unsupported' || authorization === 'unsupported' ||
      (!guided && !oauth && !pairing && transport !== 'terminal-pairing')) return invalid('UNSUPPORTED_ACCESS', 'steps');
  const email = spec.fields.filter(f => requested(f.field) && f.type === 'email');
  const mint = ops.some(op => op.verb === 'mint' && op.fields.some(requested));
  if (plan.action === 'rotate' && (!oauth || !mint || authorization !== 'legacy' ||
      !supportsReplacement(spec, access.id, Object.keys(plan.bind), profiles) ||
      !spec.fields.some(f => requested(f.field) && f.type === 'secret' && f.exposure === 'server') ||
      ops.some(op => op.verb === 'read' && op.fields.some(requested)))) return invalid('UNSUPPORTED_ROTATION', 'action');
  if (plan.action === 'edit' && mint) return invalid('ROTATION_REQUIRED', 'action');
  const picker = (!plan.action || plan.action === 'add') && Object.keys(plan.bind).length === 1 &&
    spec.fields.some(f => requested(f.field) && f.type === 'secret' && f.exposure === 'server');
  const inspect = ops.some(op => op.verb === 'inspect');
  const resource = ops.find(op => op.verb === 'discover')?.resource;
  // Required interactions follow the executor's existing safety boundaries.
  // Grouping, step titles and the placement of optional panels belong to the plan.
  const required: readonly Panel[] = [
    ...(picker ? ['ValueSourceList' as const] : []),
    'connector.select', 'connector.review',
    guided ? 'access.guided' : oauth ? 'access.oauth-pkce' : panel,
    ...(guided ? [] : ['select' as const]),
    ...(inspect ? ['requirements.confirm' as const] : []),
    ...(guided ? [] : ['configuration.confirm' as const]),
    ...(email.length ? ['text' as const] : []),
    ...(mint ? ['issue.confirm' as const] : []),
    'mapping.confirm',
  ];
  const issuers = ops.filter(op => op.verb === 'mint' && op.fields.some(requested));
  return { ok: true, required, picker, email, resource, issuers } as const;
}

export function routeIssue(plan: FlowPlan, release: Portable, access: Portable['spec']['access'][number], profiles: Profiles = installed): Issue | undefined {
  const needs = requirements(plan, release, access, profiles);
  if (!needs.ok) return needs;
  const { required, picker, email, resource } = needs;
  const declared = plan.steps.flatMap(s => 'panels' in s ? s.panels : [s.bySource.connector]);
  const missing = required.find(p => !declared.includes(p));
  if (missing) return invalid('MISSING_INTERACTION', 'steps', missing);
  if (declared.some(p => !required.includes(p))) return invalid('UNSUPPORTED_INTERACTION', 'steps');
  if (!distinct(declared)) return invalid('DUPLICATE_INTERACTION', 'steps');
  // Panels within one step form a set. Only dependencies across steps constrain order.
  const indexOf = (p: Panel) => plan.steps.findIndex(s => has(s, p));
  const misplaced = required.find((p, i) => i > 0 && indexOf(p) < indexOf(required[i - 1]));
  if (misplaced) return invalid('INTERACTION_ORDER', 'steps', misplaced);
  // These C1 roles already determine protected controls and review checks in Keep.
  // Arbitrary labels cannot route a question to a different authority.
  const role = (p: Panel) => alias(p) ? 'connector' : roles[p];
  const misplacedRole = required.find(p => role(p) && plan.steps[indexOf(p)].id !== role(p));
  if (misplacedRole) return invalid('INCOMPATIBLE_STEP', 'steps[' + indexOf(misplacedRole) + ']', misplacedRole);
  if (plan.steps.some(s => ['value-source', 'find', 'connector', 'discover', 'refine'].includes(s.id) &&
      !required.some(p => role(p) === s.id && has(s, p)))) return invalid('RESERVED_STEP', 'steps');
  const inputs = plan.steps.flatMap(s => s.inputs ?? []);
  if (!distinct(inputs)) return invalid('DUPLICATE_INPUT', 'steps');
  for (const [i, s] of plan.steps.entries()) {
    if ((has(s, 'access.guided') || has(s, 'access.oauth-pkce')) && picker !== ('bySource' in s)) return invalid('SOURCE_ROUTES_REQUIRED', 'steps[' + i + ']');
    for (const name of s.inputs ?? []) {
      const publicResource = name === resource && isPublicResource(name, profiles);
      if (!(publicResource && has(s, 'select')) && !(has(s, 'text') && email.some(f => f.field === name)))
        return invalid('INELIGIBLE_INPUT', 'steps[' + i + '].inputs');
    }
  }
}

export type PlanAction = 'add' | 'edit' | 'rotate';
const isPublic = (variable: string) => /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(variable);
function checkOutput(release: Portable, fields: readonly Readonly<{field:string;variable:string}>[]) {
  const {spec} = release;
  if (fields.some(f => !spec.fields.some(x => x.field === f.field && (x.exposure === 'public' || !isPublic(f.variable)))))
    return invalid('UNSUPPORTED_OUTPUT', 'bind');
}

function routeScope(release: Portable, fields: readonly Readonly<{field:string;variable:string}>[], profiles: Profiles) {
  const issue = checkOutput(release,fields);
  if (issue) return issue;
  const {spec} = release;
  const eligible = runnerCoverage(release, profiles).routes.filter(r => !r.problems.length &&
    fields.every(f => r.fields.includes(f.field) && !(r.method === 'api' && isPublic(f.variable))));
  return {ok:true, access:spec.access.filter(a => eligible.some(r => r.id === a.id))} as const;
}

// A display list supplies row identities, never an execution policy. Resolve
// C1 controls only when a single supported route has an unambiguous mapping.
// Do not guess from titles, synthesize rows, or infer any answer.
export function validateChecklist(raw: unknown, release: Portable, hash: string, map: readonly string[], action: PlanAction, profiles: Profiles = installed): Result {
  if (!/^[a-f0-9]{64}$/.test(hash) || hash !== release.hash) return invalid('PIN_MISMATCH', 'hash');
  if (action === 'rotate') return invalid('UNSUPPORTED_ROTATION', 'action');
  if (!Array.isArray(raw) || (action !== 'add' && action !== 'edit')) return invalid('INVALID_PLAN', 'plan');
  if (!raw.length || raw.length > 32) return invalid('INVALID_STEPS', 'steps');
  const rows = raw.map((s: unknown) => row(s) && only(s, ['id', 'title']) ? parseStep({...s, panels: []}) : undefined);
  const bad = rows.findIndex(s => !s);
  if (bad >= 0) return invalid('INVALID_STEP', 'steps[' + bad + ']');
  const list = rows.filter((s): s is Step => !!s);
  if (!distinct(list.map(s => s.id))) return invalid('DUPLICATE_STEP', 'steps');
  if (list.at(-1)?.id !== 'save') return invalid('INVALID_SAVE_STEP', 'steps');
  const fields = (() => {
    try { return mappings(action, map); } catch { return undefined; }
  })();
  if (!fields) return invalid('INVALID_VARIABLES', 'map');
  const {spec} = release;
  const bind = Object.fromEntries(fields.map(f => [f.field, f.variable]));
  const scope = routeScope(release, fields, profiles);
  if (!scope.ok) return scope;
  if (scope.access.length !== 1) return invalid(scope.access.length ? 'AMBIGUOUS_ROUTE' : 'UNSUPPORTED_ROUTE', 'bind');
  const needs = requirements({action,bind}, release, scope.access[0], profiles);
  if (!needs.ok) return needs;
  const {required, picker, email, resource, issuers} = needs;
  const dynamic = [...email.map(f => f.field), ...issuers.map(op => op.id)];
  if (email.length > 1 || issuers.length > 1 || !distinct(dynamic) ||
      dynamic.some(id => id === 'save' || Object.values(roles).includes(id))) return invalid('AMBIGUOUS_ROUTE','steps');
  const owner = (panel: Panel) => panel === 'text' ? email[0]?.field :
    panel === 'issue.confirm' ? issuers[0]?.id : roles[panel];
  const steps = list.map(({id,title}) => {
    const panels = required.filter(p => owner(p) === id);
    const access = panels.find(p => p === 'access.guided' || p === 'access.oauth-pkce');
    if (picker && access) return {id, title, bySource: {connector:access, manual:'secret.manual', existing:'secret.existing'}};
    const inputs = panels.includes('text') ? email.map(f => f.field) :
      panels.includes('select') && resource && isPublicResource(resource, profiles) ? [resource] : [];
    return {id, title, panels, ...(inputs.length ? {inputs} : {})};
  });
  return validatePlan({version:1, action, connector:spec.id+'@'+spec.version, bind, steps}, release, hash, map, action, profiles);
}

export function validatePlan(raw: unknown, release: Portable, hash: string, map: readonly string[], action: PlanAction, profiles: Profiles = installed): Result {
  if (!/^[a-f0-9]{64}$/.test(hash) || hash !== release.hash) return invalid('PIN_MISMATCH', 'hash');
  if (!row(raw) || !only(raw, ['version', 'action', 'connector', 'bind', 'steps']) ||
      !['add', 'edit', 'rotate'].includes(action) || (raw.action === undefined ? action !== 'add' : raw.action !== action)) return invalid('INVALID_PLAN', 'plan');
  if (action === 'rotate') return invalid('UNSUPPORTED_ROTATION', 'action');
  if (raw.version !== 1) return invalid('UNSUPPORTED_PLAN_VERSION', 'version');
  const { spec } = release;
  if (raw.connector !== spec.id + '@' + spec.version) return invalid('CONNECTOR_MISMATCH', 'connector');
  const fields = (() => {
    try { return mappings(action === 'add' ? 'add' : 'edit', map); } catch { return undefined; }
  })();
  if (!fields) return invalid('INVALID_VARIABLES', 'map');
  const bind = raw.bind;
  if (!row(bind) || Object.keys(bind).length !== fields.length ||
      fields.some(f => !Object.hasOwn(bind, f.field) || bind[f.field] !== f.variable)) return invalid('BINDING_MISMATCH', 'bind');
  const output = checkOutput(release,fields);
  if (output) return output;
  if (!Array.isArray(raw.steps) || !raw.steps.length || raw.steps.length > 32) return invalid('INVALID_STEPS', 'steps');
  const parsed = raw.steps.map(parseStep);
  const bad = parsed.findIndex(s => !s);
  if (bad >= 0) return invalid('INVALID_STEP', 'steps[' + bad + ']');
  const steps = parsed.filter((s): s is Step => !!s);
  if (!distinct(steps.map(s => s.id))) return invalid('DUPLICATE_STEP', 'steps');
  if (steps.some((s, i) => (s.id === 'save') !== (i === steps.length - 1) ||
      (s.id === 'save') !== ('panels' in s && s.panels.length === 0))) return invalid('INVALID_SAVE_STEP', 'steps');
  const plan: FlowPlan = Object.freeze({ version: 1, ...(raw.action === undefined ? {} : { action }), connector: raw.connector, steps: Object.freeze(steps),
    bind: Object.freeze(Object.fromEntries(fields.map(f => [f.field, f.variable]))) });
  const scope = routeScope(release, fields, profiles);
  if (!scope.ok) return scope;
  const issues = scope.access.map(a => routeIssue(plan, release, a, profiles));
  const matching = issues.filter(issue => !issue).length;
  if (matching > 1) return invalid('AMBIGUOUS_ROUTE', 'bind');
  if (matching === 1) return { ok: true, plan };
  return { ok: false, ...(issues[0] ?? invalid('UNSUPPORTED_ROUTE', 'bind')) };
}

export function validateAddPlan(raw: unknown, release: Portable, hash: string, map: readonly string[], profiles: Profiles = installed) {
  return validatePlan(raw, release, hash, map, 'add', profiles);
}

export function readPlan(file: string): unknown {
  try { return parsePlanText(readPlanText(file)); } catch { return undefined; }
}

export function checkPlanFile(source: string, opts: Readonly<{ plan: string; hash: string; map: readonly string[]; action?: PlanAction; checklist?: boolean }>) {
  const scope = { offline: true, executionAuthorized: false } as const;
  const release = (() => {
    try { return exerciseSource(source, opts.hash); } catch { return undefined; }
  })();
  if (!release) return { ...scope, ...invalid('INVALID_DEFINITION', 'source') };
  const validate = opts.checklist ? validateChecklist : validatePlan;
  const result = validate(readPlan(opts.plan), release, opts.hash, opts.map, opts.action ?? 'add');
  if (!result.ok) return { ...scope, ...result };
  const unavailable = runnerCoverage(release).routes.flatMap(route =>
    'connectorUnavailable' in route && route.connectorUnavailable ? [route.connectorUnavailable] : [])[0];
  if (unavailable && opts.action === 'edit') return { ...scope, ...invalid(unavailable, 'steps') };
  return { ...scope, ok: true, version: result.plan.version, steps: result.plan.steps.length, hash: release.hash,
    ...(unavailable ? { connectorUnavailable: unavailable, availableSources: ['manual', 'existing'] } : {}) };
}
