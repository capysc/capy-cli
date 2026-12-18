import { parseDraft, parsePair, type Draft, type Pair } from './connectorBundle';

export const draftErrors = {
  DRAFT_INVALID: 'Use a valid service, draft ID, explicit project@branch pairs and a stable request UUID.',
  DRAFT_UNAVAILABLE: 'The draft registry is unavailable. Check staging and retry with the same request ID.',
  DRAFT_FORBIDDEN: 'Check your organization and access to every selected project in Keep.',
  DRAFT_STALE: 'Refresh the draft in Keep and review its latest scope.',
  DRAFT_MISMATCH: 'Check the signed-in organization, project, service and Capy branch.',
  DRAFT_UNVERIFIED: 'The response did not match the request. Reconcile in Keep before retrying.',
  CHECKOUT_REQUIRED:
    'Open the paired project folders and include each with --checkout. Do not infer the Capy branch from Git.',
  NOT_SIGNED_IN: 'Sign in to the selected Capy organization and resume this draft.',
  STAGING_REQUIRED: 'Use the staging CLI and the matching staging Keep origin.',
  FILE_EXISTS: 'Choose a new output path. The existing file was preserved.',
  FILE_UNAVAILABLE: 'Check the local output folder and permissions.',
} as const;
type DraftCode = keyof typeof draftErrors;
export const reject = (code: DraftCode): never => {
  throw new Error(code);
};
type Scope = Readonly<{ org: string; owner: string }>;
type Checkout = Pair & Scope;
type Create = Readonly<{ service_id: string | null; service_name?: string; bindings: readonly Pair[] }>;
export const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const same = (x: Pair, y: Pair) => x.project_id === y.project_id && x.branch === y.branch;
export const sameTargets = (a: readonly Pair[], b: readonly Pair[]) =>
  a.length === b.length && a.every((x) => b.some((y) => same(x, y)));

export function verifyFolders(scope: Scope, folders: readonly Checkout[], selected: readonly Pair[]) {
  if (
    !folders.length ||
    folders.some((f) => f.org !== scope.org || f.owner !== scope.owner || !selected.some((p) => same(p, f)))
  )
    return reject('DRAFT_MISMATCH');
  const missing = selected.filter((p) => !folders.some((f) => same(p, f)));
  if (new Set(folders.map((f) => f.project_id)).size !== folders.length) return reject('DRAFT_MISMATCH');
  return missing;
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
  const bindings = pairs.map((input) => {
    const [project_id, branch, ...rest] = input.split('@');
    if (rest.length) return reject('DRAFT_INVALID');
    try {
      return parsePair({ project_id, branch }, '/bindings');
    } catch {
      return reject('DRAFT_INVALID');
    }
  });
  if (new Set(bindings.map((p) => p.project_id)).size !== bindings.length) return reject('DRAFT_INVALID');
  return service === 'other'
    ? { service_id: null, service_name: other!.trim(), bindings }
    : { service_id: service, bindings };
}

export function registry(scope: Scope, token: string, request: typeof fetch = fetch) {
  if (!validId(scope.org) || !validId(scope.owner) || !token) return reject('NOT_SIGNED_IN');
  const root = 'https://staging-api.capy.sc/orgs/' + encodeURIComponent(scope.org) + '/connector-drafts';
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
