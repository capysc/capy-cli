import {
  approvalHash,
  bundleHash,
  type Bundle,
  type Draft,
  type Host,
  parseBindings,
  runBinding,
} from './connectorBundle';
import { ManifestError } from './connectorManifest';

const sampleDraft = (b: Bundle): Draft => ({
  id: 'fixture',
  org_id: 'org',
  intent_revision: 1,
  service_id: b.manifest.service,
  service_name: b.manifest.label,
  bindings: [{ project_id: 'app', branch: 'development' }],
});
const samplePrivate = (b: Bundle, d: Draft) => ({
  connector_id: d.id,
  org_id: d.org_id,
  intent_revision: d.intent_revision,
  source: 'demo-source',
  bundle_hash: bundleHash(b),
  projects: d.bindings.map((pair) => ({
    ...pair,
    runtime: 'server',
    variables: b.manifest.outputs.map((o) => o.suffix),
  })),
});
const rejects = async (perform: () => Promise<unknown>, code: string) => {
  try {
    await perform();
  } catch (error) {
    if (error instanceof Error && error.message === code) return true;
    throw error;
  }
  throw new ManifestError('/read', 'A negative fixture was unexpectedly accepted.');
};

// This independent host contract describes columns, never values. A bundle's
// own synthetic output alone cannot detect a typo in a provider field name.
export function verifyFixture(b: Bundle, data: unknown) {
  const keys = ['id', 'label', 'source', 'response', 'input'] as const;
  const record = (v: unknown): v is Readonly<Record<string, unknown>> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  if (
    !record(data) ||
    Object.keys(data).length !== keys.length ||
    keys.some((k) => !Object.hasOwn(data, k)) ||
    data.id !== b.discover.id ||
    data.label !== b.discover.label
  )
    throw new ManifestError(
      '/',
      'Match the independent discovery columns and supply source, response and input maps.',
    );
  for (const from of ['source', 'response', 'input'] as const) {
    const columns = data[from];
    const rules = b.read.filter((r) => r.from === from);
    if (!record(columns) || Object.keys(columns).length !== rules.length)
      throw new ManifestError('/' + from, 'Compare the requested columns with the runner contract.');
    for (const rule of rules) {
      const spec = Object.hasOwn(columns, rule.key) ? columns[rule.key] : undefined;
      const output = b.manifest.outputs.find((o) => o.field === rule.field);
      if (
        !output ||
        !Array.isArray(spec) ||
        spec.length !== 2 ||
        spec[0] !== output.suffix ||
        spec[1] !== output.type
      )
        throw new ManifestError(
          '/' + from + '/' + rule.key,
          'Match the runner column to its exact [suffix, type] pair. Never include values.',
        );
    }
  }
}

// Generated fixtures use no operator data, credentials, network or disk writes.
export async function exerciseBundle(
  b: Bundle,
  d: Draft = sampleDraft(b),
  privateData: unknown = samplePrivate(b, d),
) {
  const bindings = parseBindings(privateData, b, d);
  const owner = 'synthetic';
  const value = (field: string) =>
    b.manifest.outputs.find((o) => o.field === field)?.type === 'url'
      ? 'https://' + field + '.example.invalid'
      : 'synthetic-' + field;
  const record = (from: string) =>
    Object.fromEntries(b.read.filter((r) => r.from === from).map((r) => [r.key, value(r.field)]));
  const source = { [b.discover.id]: bindings.source, [b.discover.label]: 'Example', ...record('source') };
  const results = await Promise.all(
    bindings.projects.map(async (target) => {
      const scope = {
        ...target,
        org_id: d.org_id,
        owner,
        account: 'fixture-account',
        source: bindings.source,
        intent_revision: d.intent_revision,
      };
      const grant = { owner, status: 'approved', hash: approvalHash(scope, bindings) } as const;
      const host: Host = {
        current: async () => scope,
        grant: async () => grant,
        discover: async () => [source],
        read: async (rules) => ({
          response: Object.fromEntries(
            rules.filter((r) => r.from === 'response').map((r) => [r.key, value(r.field)]),
          ),
          input: Object.fromEntries(
            rules.filter((r) => r.from === 'input').map((r) => [r.key, value(r.field)]),
          ),
        }),
        seal: async (values) => {
          if (
            Object.keys(values).length !== target.variables.length ||
            target.variables.some((name) => {
              const output = b.manifest.outputs.find(
                (o) => name === o.suffix || name.endsWith('_' + o.suffix),
              );
              return !output || values[name] !== value(output.field);
            })
          )
            throw new Error('FIXTURE_MISMATCH');
        },
      };
      const run = (overrides: Partial<Host> = {}) => runBinding(b, d, bindings, { ...host, ...overrides });
      const ok = await run();
      const forbidden = async (): Promise<never> => {
        throw new Error('UNEXPECTED_IO');
      };
      const deny = { seal: forbidden, read: forbidden, discover: forbidden };
      await rejects(
        () => run({ ...deny, current: async () => ({ ...scope, account: 'another' }) }),
        'SCOPE_CHANGED',
      );
      await rejects(
        () =>
          run({
            ...deny,
            grant: async () => ({
              ...grant,
              hash: approvalHash({ ...scope, project_id: target.project_id + '-other' }, bindings),
            }),
          }),
        'SCOPE_CHANGED',
      );
      await rejects(
        () => run({ ...deny, current: async () => ({ ...scope, branch: scope.branch + '-wrong' }) }),
        'SCOPE_CHANGED',
      );
      await rejects(
        () => run({ ...deny, grant: async () => ({ ...grant, status: 'revoked' }) }),
        'SCOPE_CHANGED',
      );
      await rejects(
        () => run({ ...deny, grant: async () => ({ ...grant, hash: 'different' }) }),
        'SCOPE_CHANGED',
      );
      await rejects(
        () => run({ ...deny, discover: async () => [source, source] }),
        'INVALID_PROVIDER_OUTPUT',
      );
      await rejects(
        () =>
          run({
            seal: forbidden,
            discover: async () => [{ [b.discover.id]: bindings.source, [b.discover.label]: 'Example' }],
            read: async () => ({ input: {}, response: {} }),
          }),
        'INVALID_PROVIDER_OUTPUT',
      );
      return { runtime: target.runtime, fields: ok.fields };
    }),
  );
  const secret = b.manifest.outputs.find((o) => o.type === 'secret');
  if (secret) {
    const projects = bindings.projects.map((p, i) =>
      i !== 0 ? p : { ...p, runtime: 'browser', variables: [secret.suffix] },
    );
    await rejects(async () => parseBindings({ ...bindings, projects }, b, d), 'INVALID_MANIFEST');
  }
  const checked = b.read
    .map((r) => r.field)
    .filter((field) => results.some((target) => target.fields.includes(field)));
  return {
    checked,
    targets: results,
    wrongBranchRejected: true,
    wrongAccountRejected: true,
    crossProjectGrantRejected: true,
    revocationEnforced: true,
    staleApprovalRejected: true,
    malformedOutputRejected: true,
    browserSecretRejected: secret ? true : null,
  };
}
