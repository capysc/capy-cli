import { createHash } from 'node:crypto';
import {
  ManifestError,
  mapVariables,
  parseManifest,
  readMapped,
  schema,
  type Manifest,
} from './connectorManifest';

// Portable code is a bounded projection over runner-supplied JSON. It cannot
// supply a credential, choose a destination or initiate arbitrary I/O.
type Origin = 'source' | 'response' | 'input';
type Rule = Readonly<{ field: string; from: Origin; key: string }>;
export type Bundle = Readonly<{
  format: 2;
  manifest: Manifest;
  discover: Readonly<{ id: string; label: string }>;
  read: readonly Rule[];
}>;
type Json = Readonly<Record<string, unknown>>;
export type ProjectBinding = Readonly<{ project_id: string }>;
type OperationTarget = ProjectBinding & Readonly<{ branch: string }>;
export type Draft = Readonly<{
  id: string;
  org_id: string;
  service_id: string | null;
  service_name: string;
  intent_revision: number;
  bindings: readonly ProjectBinding[];
}>;
type Binding = OperationTarget & Readonly<{ runtime: 'browser' | 'server'; variables: readonly string[] }>;
export type Bindings = Readonly<{
  connector_id: string;
  org_id: string;
  intent_revision: number;
  bundle_hash: string;
  source: string;
  projects: readonly Binding[];
}>;

const invalid = (location: string, remedy: string): never => {
  throw new ManifestError(location, remedy);
};
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
function object(v: unknown, keys: readonly string[], at: string) {
  if (!isObject(v) || keys.length !== Object.keys(v).length || keys.some((key) => !Object.hasOwn(v, key)))
    return invalid(at, 'Use exactly these properties — ' + keys.join(', ') + '.');
  return v;
}
const namePattern = '^[a-zA-Z][a-zA-Z0-9_-]{0,63}$';
const identifier = (v: unknown, at: string) =>
  typeof v === 'string' &&
  new RegExp(namePattern).test(v) &&
  !['prototype', 'constructor', '__proto__'].includes(v)
    ? v
    : invalid(at, 'Use a plain field name.');
const serverOnly = /(?:^|_)(?:SECRET|PRIVATE_KEY|SERVICE_ROLE|ADMIN_KEY|API_TOKEN|ACCESS_TOKEN)(?:_|$)/;
const plain = (v: unknown, at: string) =>
  typeof v === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(v)
    ? v
    : invalid(at, 'Use the exact identifier from the selected scope.');
const keySpec = { type: 'string', pattern: namePattern };
const strict = (properties: Json) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const origins = ['source', 'response', 'input'] as const;
export const bundleSchema = {
  $schema: schema.$schema,
  ...strict({
    format: { const: 2 },
    manifest: schema,
    discover: strict({ id: keySpec, label: keySpec }),
    read: {
      type: 'array',
      minItems: 1,
      maxItems: 12,
      items: strict({ field: keySpec, from: { enum: origins }, key: keySpec }),
    },
  }),
};
export function parseBundle(data: unknown): Bundle {
  const b = object(data, bundleSchema.required, '/');
  if (b.format !== 2) return invalid('/format', 'Use format 2 for a portable implementation.');
  const manifest = (() => {
    try {
      return parseManifest(b.manifest);
    } catch (e) {
      if (e instanceof ManifestError) return invalid('/manifest' + e.location, e.remedy);
      throw e;
    }
  })();
  const discover = object(b.discover, ['id', 'label'], '/discover');
  const id = identifier(discover.id, '/discover/id');
  const label = identifier(discover.label, '/discover/label');
  if (id === label) return invalid('/discover', 'Use separate identifier and label fields.');
  if (!Array.isArray(b.read) || b.read.length !== manifest.outputs.length)
    return invalid('/read', 'Declare one read rule per output.');
  const read = b.read.map((v: unknown, i: number): Rule => {
    const at = '/read/' + i;
    const r = object(v, ['field', 'from', 'key'], at);
    const field = identifier(r.field, at + '/field');
    const output = manifest.outputs.find((o) => o.field === field);
    const from = origins.find((k) => k === r.from);
    const key = identifier(r.key, at + '/key');
    if (!output || !from) return invalid(at, 'Match a declared output and choose source, response or input.');
    const sensitive = [key, field, output.suffix].some((name) =>
      serverOnly.test(
        name
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .replaceAll('-', '_')
          .toUpperCase(),
      ),
    );
    if (sensitive && output.type !== 'secret')
      return invalid(at, 'Declare server credentials as secret and keep them off browser clients.');
    if (from === 'source' && (output.type === 'secret' || key === id || key === label))
      return invalid(at, 'Keep discovery metadata separate from credentials and identifiers.');
    return { field, from, key };
  });
  if (
    new Set(read.map((r) => r.field)).size !== read.length ||
    new Set(read.map((r) => r.from + '/' + r.key)).size !== read.length
  )
    return invalid('/read', 'Use each field and each input exactly once.');
  return { format: 2, manifest, discover: { id, label }, read };
}
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const bundleHash = (b: Bundle) => sha(parseBundle(b));

export function parseProjectBinding(data: unknown, at: string): ProjectBinding {
  if (!isObject(data) || typeof data.project_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.project_id))
    return invalid(at + '/project_id', 'Use the exact project ID from the paired checkout.');
  return { project_id: data.project_id };
}

function parseOperationTarget(data: unknown, at: string): OperationTarget {
  if (
    !isObject(data) ||
    typeof data.branch !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(data.branch) ||
    data.branch.includes('..') ||
    data.branch.includes('//') ||
    data.branch.endsWith('/')
  )
    return invalid(at + '/branch', 'Provide the explicit Capy branch.');
  return { ...parseProjectBinding(data, at), branch: data.branch };
}
export function parseDraft(data: unknown): Draft {
  if (
    !isObject(data) ||
    !Array.isArray(data.bindings) ||
    data.bindings.length < 1 ||
    data.bindings.length > 64 ||
    typeof data.intent_revision !== 'number' ||
    !Number.isSafeInteger(data.intent_revision) ||
    data.intent_revision < 1 ||
    typeof data.service_name !== 'string' ||
    !data.service_name.trim() ||
    data.service_name.length > 100 ||
    /[\p{C}]/u.test(data.service_name)
  )
    return invalid('/', 'Use the full connector draft returned by Keep.');
  const bindings = data.bindings.map((p: unknown, i: number) => parseProjectBinding(p, '/bindings/' + i));
  if (new Set(bindings.map((p) => p.project_id)).size !== bindings.length)
    return invalid('/bindings', 'Select each project once.');
  return {
    id: plain(data.id, '/id'),
    org_id: plain(data.org_id, '/org_id'),
    service_name: data.service_name,
    service_id: data.service_id === null ? null : plain(data.service_id, '/service_id'),
    intent_revision: data.intent_revision,
    bindings,
  };
}
export function parseBindings(data: unknown, b: Bundle, draft: Draft): Bindings {
  const d = parseDraft(draft);
  const v = object(
    data,
    ['connector_id', 'org_id', 'intent_revision', 'bundle_hash', 'source', 'projects'],
    '/',
  );
  if (
    v.connector_id !== d.id ||
    v.org_id !== d.org_id ||
    v.intent_revision !== d.intent_revision ||
    (d.service_id === null ? d.service_name !== b.manifest.label : d.service_id !== b.manifest.service)
  )
    return invalid('/connector_id', 'Reload the exact organization, service and draft revision.');
  const hash = bundleHash(b);
  if (v.bundle_hash !== hash)
    return invalid('/bundle_hash', 'Inspect the changes and bind the exact hash from connector check.');
  if (!Array.isArray(v.projects) || v.projects.length !== d.bindings.length)
    return invalid('/projects', 'Inspect every selected checkout and include every project exactly once.');
  const projects = v.projects.map((value: unknown, i: number): Binding => {
    const at = '/projects/' + i;
    const p = object(value, ['project_id', 'branch', 'runtime', 'variables'], at);
    const target = parseOperationTarget(p, at);
    if (!d.bindings.some((a) => a.project_id === target.project_id))
      return invalid(at + '/project_id', 'Select a project from the draft.');
    if (p.runtime !== 'browser' && p.runtime !== 'server')
      return invalid(at + '/runtime', 'Identify the actual consumer from code.');
    if (!Array.isArray(p.variables) || !p.variables.every((x: unknown) => typeof x === 'string'))
      return invalid(at + '/variables', 'List only variable names.');
    const fields = (() => {
      try {
        return mapVariables(b.manifest, p.variables);
      } catch {
        return invalid(
          at + '/variables',
          'Match the declared suffixes and avoid public prefixes on secrets.',
        );
      }
    })();
    if (
      p.runtime === 'browser' &&
      fields.some(
        (f) =>
          serverOnly.test(f.variable) ||
          b.manifest.outputs.find((o) => o.field === f.field)?.type === 'secret',
      )
    )
      return invalid(at + '/variables', 'Remove server-only fields from this browser binding.');
    return { ...target, runtime: p.runtime, variables: [...p.variables] };
  });
  if (new Set(projects.map((p) => p.project_id)).size !== projects.length)
    return invalid('/projects', 'Each project needs its own binding.');
  return {
    connector_id: d.id,
    org_id: d.org_id,
    intent_revision: d.intent_revision,
    bundle_hash: hash,
    source: plain(v.source, '/source'),
    projects,
  };
}

// A host supplies normalized discovery data and requested fields. No dynamic
// property traversal, ambient provider SDK, network call or script evaluation.
type Result = Readonly<{ source: unknown; response: unknown; input: unknown }>;
const badOutput = (): never => {
  throw new Error('INVALID_PROVIDER_OUTPUT');
};
const own = (v: unknown, k: string) => (isObject(v) && Object.hasOwn(v, k) ? v[k] : badOutput());
export function discoverSources(b: Bundle, rows: unknown) {
  if (!Array.isArray(rows) || rows.length > 150) return badOutput();
  const sources = rows.map((row: unknown) => {
    const id = own(row, b.discover.id);
    const label = own(row, b.discover.label);
    if (
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(id) ||
      typeof label !== 'string' ||
      !label.trim() ||
      label.length > 100 ||
      /[\p{C}]/u.test(label)
    )
      return badOutput();
    return { id, label };
  });
  if (new Set(sources.map((s) => s.id)).size !== sources.length) return badOutput();
  return sources;
}
export async function projectFields(b: Bundle, binding: Binding, source: string, data: Result) {
  if (own(data.source, b.discover.id) !== source) return badOutput();
  const mapping = mapVariables(b.manifest, binding.variables);
  return readMapped(b.manifest, mapping, async (requested) =>
    Object.fromEntries(
      requested.map(({ field }) => {
        const rule = b.read.find((r) => r.field === field);
        if (!rule) return badOutput();
        const value = own(data[rule.from], rule.key);
        if (typeof value !== 'string') return badOutput();
        return [field, value];
      }),
    ),
  );
}

type Grant = Readonly<{ hash: string; status: 'approved' | 'revoked'; owner: string }>;
// Account is the host's verified, opaque provider principal. The complete
// draft is pinned but authorization is for just one destination in it.
type Principal = Readonly<{ owner: string; account: string; project_id: string }>;
export const approvalHash = ({ owner, account, project_id }: Principal, bindings: Bindings) =>
  sha({ purpose: 'connector-read-v2', owner, account, project_id, bindings });
export type Host = Readonly<{
  current: () => Promise<
    Readonly<
      OperationTarget &
        Principal & {
          org_id: string;
          runtime: Binding['runtime'];
          source: string;
          intent_revision: number;
        }
    >
  >;
  grant: () => Promise<Grant>;
  discover: () => Promise<unknown>;
  read: (
    rules: readonly Rule[],
    selected: Readonly<{ account: string; source: string }>,
  ) => Promise<Pick<Result, 'response' | 'input'>>;
  seal: (values: Readonly<Record<string, string>>) => Promise<void>;
}>;

// The host, not the portable file, owns all capabilities. Never retry a write.
export async function runBinding(bundle: Bundle, draft: Draft, privateData: unknown, host: Host) {
  const b = parseBundle(bundle);
  const bindings = parseBindings(privateData, b, draft);
  const active = await host.current();
  const target = bindings.projects.find((p) => p.project_id === active.project_id);
  if (!target) throw new Error('SCOPE_CHANGED');
  if (!active.account?.trim()) throw new Error('SCOPE_CHANGED');
  const expected = approvalHash(active, bindings);
  const check = async () => {
    const c = await host.current();
    const grant = await host.grant();
    if (
      !active.owner ||
      c.org_id !== bindings.org_id ||
      c.owner !== active.owner ||
      c.account !== active.account ||
      c.project_id !== target.project_id ||
      c.branch !== target.branch ||
      c.runtime !== target.runtime ||
      c.source !== bindings.source ||
      c.intent_revision !== bindings.intent_revision ||
      grant.owner !== active.owner ||
      grant.hash !== expected ||
      grant.status !== 'approved'
    )
      throw new Error('SCOPE_CHANGED');
  };
  await check();
  const rows = await host.discover();
  const index = discoverSources(b, rows).findIndex((s) => s.id === bindings.source);
  if (index < 0 || !Array.isArray(rows)) throw new Error('SOURCE_UNAVAILABLE');
  const mapping = mapVariables(b.manifest, target.variables);
  const rules = b.read.filter((r) => mapping.some((m) => m.field === r.field));
  await check();
  const requestedRules = rules.filter((r) => r.from !== 'source');
  const response = requestedRules.length
    ? await host.read(requestedRules, { account: active.account, source: bindings.source })
    : { input: {}, response: {} };
  for (const from of ['input', 'response'] as const) {
    const data = response[from];
    const requested = rules.filter((r) => r.from === from);
    if (
      !isObject(data) ||
      Object.keys(data).length !== requested.length ||
      requested.some((r) => !Object.hasOwn(data, r.key))
    )
      return badOutput();
  }
  const values = await projectFields(b, target, bindings.source, { ...response, source: rows[index] });
  await check();
  await host.seal(values);
  return { ok: true, fields: mapping.map((m) => m.field), implementation: bindings.bundle_hash };
}
