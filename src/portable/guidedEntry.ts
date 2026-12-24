import { isDeepStrictEqual } from 'node:util';
import { FlowDeclined } from '../connectors/resolveFlowConflicts';
import { type interactiveFlow } from '../connectors/retrievalEngine';
import { operationRunner, type Portable } from './exercise';
import type { Scope } from './localTool';
import type { Execution } from './runnerFor';
import { connectorRelease } from '../config/connectorRelease';

type Row = Readonly<Record<string, unknown>>;
type Flow = ReturnType<typeof interactiveFlow>;
const refuse = (): never => { throw Error('RUNNER_UNAVAILABLE'); };
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : refuse();

// A browser guide supplies only a destination and instructions for the requested
// variable. The approved definition has no provider session or account binding.
export function guidedRoute({ spec, implementations }: Portable, id: string) {
  const [field] = spec.fields;
  const [read] = spec.operations;
  const [access] = spec.access;
  if (spec.tools.length || spec.access.length !== 1 || spec.operations.length !== 1 ||
      spec.fields.length !== 1 || field.type !== 'secret' || field.exposure !== 'server' ||
      read.id !== 'read' || read.verb !== 'read' || read.scopes.length ||
      !isDeepStrictEqual(read.access, [id]) || !isDeepStrictEqual(read.fields, [field.field]) ||
      access.id !== id || access.method !== 'browser' || access.auth !== 'client_sealed' ||
      !implementations.every(i => i.handler.kind === 'script')) return;
  return { field: field.field };
}

export function trustedGuidedPage(release: Portable) {
  const page = connectorRelease?.guidedPages?.[release.hash];
  if (typeof page !== 'string') return;
  try {
    const url = new URL(page);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && url.href === page &&
        release.spec.hosts.includes(url.hostname)) return page;
  } catch { return; }
}

export function guidedEntry(release: Portable, scope: Scope, execution: Execution) {
  const { access, expires, check } = execution;
  check();
  const route = guidedRoute(release, access);
  const mapping = scope.fields[0];
  if (!route || !['add','edit'].includes(scope.mode) || scope.fields.length !== 1 ||
      scope.hash !== release.hash || scope.version !== release.spec.version || mapping.field !== route.field ||
      /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(mapping.variable)) return refuse();
  const page = trustedGuidedPage(release) ?? refuse();
  const collectGuided = async (flow: Flow, deadline: number, validate: () => Promise<void>) => {
    await validate();
    check();
    const invoke = await operationRunner(release);
    const guide = row(invoke('read', access, { phase: 'request', page }));
    const line = row(guide.line)[mapping.field];
    if (guide.url !== page || typeof line !== 'string' || !line || line.length > 300) return refuse();
    await validate();
    check();
    const n = flow.nextNumber;
    const id = 'guided-' + n;
    const field = { name:mapping.variable, service:release.spec.service, exists:scope.mode === 'edit', find:{url:page,line} };
    const turn = { kind:'question', id, goal:'connector', secret:true,
      elicitation:{kind:'secret',fields:[field],reveal:false} };
    const pending = { id,n,goal:'connector',fingerprint:id,kind:'secret',fields:[{name:field.name}] } as const;
    await flow.send('turn',{v:1,turn},s=>({...s,pending,secretSince:s.secretSince??new Date().toISOString()}));
    const event = await flow.next(deadline);
    if (event.kind !== 'answer' || !event.secret || event.question.fingerprint !== id ||
        event.answer.turn !== id || !('values' in event.answer)) throw new FlowDeclined();
    await validate();
    check();
    const value = event.answer.values[field.name];
    if (typeof value !== 'string' || !value) throw new FlowDeclined();
    return value;
  };
  return { collectGuided, check, expires, cleanup: () => undefined };
}
