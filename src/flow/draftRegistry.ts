import { protectedPair, type Deployment } from '../config/connectorDeployment';
import { FlowRuntimeError } from '../errors/flowRuntimeError';

export type ProjectBinding = Readonly<{ project_id: string }>;
export type Draft = Readonly<{
  id: string;
  org_id: string;
  service_id: string | null;
  service_name: string;
  intent_revision: number;
  bindings: readonly ProjectBinding[];
}>;

export const draftErrors = {
  DRAFT_INVALID: 'Use a valid service, draft ID, project IDs and a stable request UUID.',
  DRAFT_UNAVAILABLE: 'The draft registry is unavailable. Check the connection and retry with the same request ID.',
  DRAFT_FORBIDDEN: 'Check your organization and access to every selected project in Keep.',
  DRAFT_STALE: 'Refresh the draft in Keep and review its latest scope.',
  DRAFT_MISMATCH: 'Check the signed-in organization, project and service.',
  DRAFT_UNVERIFIED: 'The response did not match the request. Reconcile in Keep before retrying.',
  CHECKOUT_REQUIRED:
    'Open the paired project folders and include each with --checkout. Verify each folder with capy info --json.',
  NOT_SIGNED_IN: 'Sign in to the selected Capy organization and resume this draft.',
  DEPLOYMENT_REQUIRED: 'Configure a matching API and Keep origin.',
  FILE_EXISTS: 'Choose a new output path. The existing file was preserved.',
  FILE_UNAVAILABLE: 'Check the local output folder and permissions.',
} as const;
type DraftCode = keyof typeof draftErrors;
export const reject = (code: DraftCode): never => {
  throw new FlowRuntimeError(code);
};
type Scope = Readonly<{ org: string; owner: string }>;
type Create = Readonly<{ service_id: string | null; service_name?: string; bindings: readonly ProjectBinding[] }>;
export const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const sameTargets = (a: readonly ProjectBinding[], b: readonly ProjectBinding[]) =>
  a.length === b.length && a.every((x) => b.some((y) => x.project_id === y.project_id));

const parseBinding = (data: unknown): ProjectBinding => {
  const id = (data as ProjectBinding | null)?.project_id;
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? { project_id: id } : reject('DRAFT_INVALID');
};
export function parseDraft(data: unknown): Draft {
  const { id, org_id, service_id, service_name, intent_revision, bindings } = (data ?? {}) as Draft;
  if (!validId(id) || !validId(org_id) || (service_id !== null && !validId(service_id)) ||
      typeof service_name !== 'string' || !service_name.trim() || service_name.length > 100 || /[\p{C}]/u.test(service_name) ||
      !Number.isSafeInteger(intent_revision) || intent_revision < 1 ||
      !Array.isArray(bindings) || bindings.length < 1 || bindings.length > 64) return reject('DRAFT_UNVERIFIED');
  const projects = bindings.map(parseBinding);
  if (new Set(projects.map(p => p.project_id)).size !== projects.length) return reject('DRAFT_UNVERIFIED');
  return { id, org_id, service_id, service_name, intent_revision, bindings: projects };
}
export function createIntent(service: string, other: string | undefined, pairs: readonly string[]): Create {
  if (
    service.length > 48 ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(service) ||
    (service === 'other'
      ? !other?.trim() || other.length > 100 || /[\p{C}]/u.test(other)
      : other !== undefined) ||
    !pairs.length ||
    pairs.length > 64
  )
    return reject('DRAFT_INVALID');
  const bindings = pairs.map((project_id) => parseBinding({ project_id }));
  if (new Set(bindings.map((p) => p.project_id)).size !== bindings.length) return reject('DRAFT_INVALID');
  return service === 'other'
    ? { service_id: null, service_name: other!.trim(), bindings }
    : { service_id: service, bindings };
}

export function registry(deployment: Deployment, scope: Scope, token: string, request: typeof fetch = fetch) {
  if (!validId(scope.org) || !validId(scope.owner) || !token) return reject('NOT_SIGNED_IN');
  if (protectedPair(deployment.api, deployment.keep) !== deployment) return reject('DEPLOYMENT_REQUIRED');
  const root = deployment.api + '/orgs/' + encodeURIComponent(scope.org) + '/connector-drafts';
  const call = async (path: string, body?: Create, key?: string): Promise<unknown> => {
    if (body && (!key || !uuid.test(key))) return reject('DRAFT_INVALID');
    const response = await request(root + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': key! } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(() => reject('DRAFT_UNAVAILABLE'));
    if (response.status === 401) return reject('NOT_SIGNED_IN');
    if (response.status === 403) return reject('DRAFT_FORBIDDEN');
    if (response.status === 409 || response.status === 412) return reject('DRAFT_STALE');
    if (!response.ok) return reject('DRAFT_UNAVAILABLE');
    return response.json().catch(() => reject('DRAFT_UNVERIFIED'));
  };
  const decode = (data: unknown): Draft => {
    const draft = (() => {
      try {
        return parseDraft(data);
      } catch {
        return reject('DRAFT_UNVERIFIED');
      }
    })();
    if (draft.org_id !== scope.org) return reject('DRAFT_MISMATCH');
    return draft;
  };
  const list = async () => {
    const response = await call('');
    if (
      !response ||
      typeof response !== 'object' ||
      !('drafts' in response) ||
      !Array.isArray(response.drafts) ||
      ('org_id' in response && response.org_id !== scope.org)
    )
      return reject('DRAFT_UNVERIFIED');
    const drafts = response.drafts.map(decode);
    if (new Set(drafts.map((d) => d.id)).size !== drafts.length) return reject('DRAFT_UNVERIFIED');
    return drafts;
  };
  const get = async (id: string) => {
    if (!validId(id)) return reject('DRAFT_INVALID');
    const draft = decode(await call('/' + encodeURIComponent(id)));
    if (draft.id !== id) return reject('DRAFT_MISMATCH');
    return draft;
  };
  const create = async (intent: Create, key: string) => {
    const result = decode(await call('', intent, key));
    if (
      result.service_id !== intent.service_id ||
      (!result.service_id && result.service_name !== intent.service_name) ||
      !sameTargets(result.bindings, intent.bindings)
    )
      return reject('DRAFT_UNVERIFIED');
    return result;
  };
  return { list, get, create };
}
