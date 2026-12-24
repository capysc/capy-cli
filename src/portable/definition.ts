// Schemas pinned from capysc/capy-connectors 032171b. Validate bytes, never load a module.
import { declaredDomainFields } from './domainEmail';
import { savedFields } from './savedFields';
import Ajv from 'ajv';
import { createHash } from 'node:crypto';
import connector from './connector.schema.json';
import bundle from './bundle.schema.json';

type Access = Readonly<{
  id: string;
  method: 'api' | 'cli' | 'browser';
  auth: 'ambient' | 'none' | 'tool_login' | 'client_sealed';
  tool?: string;
}>;
type Operation = Readonly<{
  id: string;
  verb: string;
  resource: string;
  fields: readonly string[];
  scopes: readonly string[];
  access: readonly string[];
}>;
export type Spec = Readonly<{
  id: string;
  service: string;
  label: string;
  version: number;
  hosts: readonly string[];
  tools: readonly Readonly<{ name: string; exact: string }>[];
  resources: readonly Readonly<{ id: string; label: string }>[];
  fields: readonly Readonly<{ field: string; exposure: string; label: string; type: string }>[];
  access: readonly Access[];
  operations: readonly Operation[];
}>;
type Handler =
  | Readonly<{ kind: 'script'; path: string }>
  | Readonly<{
      kind: 'projection';
      columns: readonly Readonly<{ field: string; from: string; key: string }>[];
    }>;
type Bundle = Readonly<{
  spec: Spec;
  generated: Readonly<{ spec_sha256: string; by: string }>;
  implementations: readonly Readonly<{ operation: string; access: string; handler: Handler }>[];
}>;
const validate = new Ajv({ strict: true, ownProperties: true })
  .addSchema(connector, 'connector.schema.json')
  .compile<Bundle>(bundle);
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const refuse = (): never => {
  throw new Error('INVALID_DEFINITION');
};
const unique = (keys: readonly string[]) => keys.length === new Set(keys).size;
const same = (a: readonly string[], b: readonly string[]) =>
  unique(a) && a.length === b.length && b.every((key) => a.includes(key));
const object = (value: unknown): value is Readonly<Record<string, unknown>> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export function parsePortable(artifact: string, specText: string) {
  if (
    typeof artifact !== 'string' ||
    typeof specText !== 'string' ||
    Buffer.byteLength(artifact) + Buffer.byteLength(specText) > 30000
  )
    return refuse();
  const accepted = parseArtifact(artifact);
  if (
    JSON.stringify(JSON.parse(specText)) !== JSON.stringify(accepted.spec) ||
    digest(specText) !== accepted.specHash
  )
    return refuse();
  return { ...accepted, specText };
}

// An exported release contains the spec inside the bundle and its source digest.
// Only allow replay with an independently supplied digest of the complete artifact.
export function parsePinnedRelease(artifact: string, hash: string) {
  if (Buffer.byteLength(artifact) > 30000 || digest(artifact) !== hash) return refuse();
  return parseArtifact(artifact);
}

function parseArtifact(artifact: string) {
  const parsed: unknown = JSON.parse(artifact);
  if (
    !object(parsed) ||
    !same(Object.keys(parsed), ['bundle', 'scripts']) ||
    !validate(parsed.bundle) ||
    !object(parsed.scripts)
  )
    return refuse();
  const { bundle: definition, scripts } = parsed;
  const { spec, implementations, generated } = definition;
  if (
    JSON.stringify({ bundle: definition, scripts }) !== artifact ||
    generated.by !== 'agent' ||
    spec.version > 2147483647
  )
    return refuse();
  const fields = spec.fields.map((f) => f.field);
  const tools = spec.tools.map((t) => t.name);
  const resources = spec.resources.map((r) => r.id);
  if (
    ![fields, tools, resources, spec.operations.map((o) => o.id), spec.access.map((a) => a.id)].every(unique)
  )
    return refuse();
  for (const a of spec.access) {
    if ((a.method === 'cli' || a.auth === 'tool_login' || a.tool) && (!a.tool || !tools.includes(a.tool)))
      return refuse();
    if (a.method !== 'cli' && !spec.hosts.length) return refuse();
  }
  declaredDomainFields(spec);
  for (const op of spec.operations) {
    savedFields(spec, op);
    const order = op.access.map((key) =>
      ['api', 'cli', 'browser'].indexOf(spec.access.find((a) => a.id === key)?.method ?? ''),
    );
    if (
      !resources.includes(op.resource) ||
      order.some((rank, i) => rank < 0 || (i > 0 && rank < order[i - 1])) ||
      op.fields.some((key) => !fields.includes(key)) ||
      (['read', 'mint', 'deploy'].includes(op.verb) && !op.fields.length)
    )
      return refuse();
  }
  if (
    !same(
      implementations.map((i) => i.operation + '/' + i.access),
      spec.operations.flatMap((op) => op.access.map((key) => op.id + '/' + key)),
    )
  )
    return refuse();
  for (const { handler, operation } of implementations) {
    if (handler.kind === 'projection') {
      const op = spec.operations.find((o) => o.id === operation);
      if (
        !op ||
        op.verb !== 'read' || savedFields(spec, op).length > 0 ||
        !same(
          handler.columns.map((c) => c.field),
          op.fields,
        )
      )
        return refuse();
    }
  }
  const paths = [
    ...new Set(implementations.flatMap((i) => (i.handler.kind === 'script' ? [i.handler.path] : []))),
  ];
  const keys = Object.keys(scripts);
  if (
    !same(keys, paths) ||
    keys.some(
      (key, i) =>
        (i > 0 && key <= keys[i - 1]) || typeof scripts[key] !== 'string' || !String(scripts[key]).trim(),
    )
  )
    return refuse();
  return {
    spec,
    hash: digest(artifact),
    artifact,
    specHash: generated.spec_sha256,
    implementations,
    scripts: scripts as Readonly<Record<string, string>>,
  };
}
