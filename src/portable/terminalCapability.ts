import { DiscoveryFailure } from './discoveryFailure';
import { isDeepStrictEqual } from 'node:util';
import type { Spec } from './definition';
import type { Source } from './configuration';
import type { localGrant } from './localTool';
import { displayName } from './sourceIdentity';
import { candidate, identity, installed, marked, matches, refuse, sameScopes, validId, valueAt,
  type Profiles, type Terminal } from './transportPolicy';

type Grant = ReturnType<typeof localGrant>;
export const pairingScope = 'runner:terminal-pairing';

export function terminalProfile(spec: Spec, access: string, profiles: Profiles = installed) {
  const ops = spec.operations.filter(op => op.access.includes(access));
  const profile = candidate(spec, access, profiles);
  const read = ops.find(op => op.verb === 'read');
  if (profile?.protocol !== 'terminal-pairing' || !sameScopes(ops.map(op => op.verb), ['discover','read']) ||
      !read?.fields.length || read.resource !== profile.resource || !sameScopes(read.scopes, profile.read) ||
      !sameScopes(read.fields, spec.fields.map(f => f.field)) ||
      !spec.fields.every(f => f.exposure === profile.exposure && profile.types.includes(f.type))) return;
  // A type-only rule is unambiguous only when the package returns one field of that type.
  for (const type of profile.types) {
    const group = profile.cli.outputs[type];
    const fields = spec.fields.filter(field => field.type === type).map(field => field.field);
    if ('fields' in group ? !sameScopes(fields, Object.keys(group.fields)) : fields.length > 1) return;
  }
  return profile;
}

export function terminalRoute(spec: Spec, access: string, profiles: Profiles = installed) {
  if (!marked(spec, 'terminal-pairing')) return 'legacy';
  return terminalProfile(spec, access, profiles) ? 'terminal-pairing' : 'unsupported';
}

export function terminalProof(spec: Spec, grant: Pick<Grant, 'access' | 'challenge' | 'login' |
    'discover' | 'read' | 'tool' | 'version' | 'env'> & Readonly<{scope: Pick<Grant['scope'], 'mode'>}>,
    hash: string, profiles: Profiles = installed) {
  const profile = terminalProfile(spec, grant.access, profiles);
  if (!profile) return refuse();
  const { endpoint, sessionParam, publicKeyParam, tool, exact, cli } = profile;
  const challenge = { base: endpoint, session: sessionParam, publicKey: publicKeyParam };
  if (grant.tool !== tool || grant.version !== exact || !isDeepStrictEqual(grant.env, cli.env) ||
      !isDeepStrictEqual(grant.challenge, challenge) || !isDeepStrictEqual(grant.login, cli.login) ||
      !isDeepStrictEqual(grant.discover, cli.discover) ||
      !(isDeepStrictEqual(grant.read, cli.read) ||
        (grant.scope.mode === 'configure' && isDeepStrictEqual(grant.read, [])))) return refuse();
  const wire = marked(spec, 'terminal-pairing') ?
    { protocol: 'terminal-pairing', tool, hash, endpoint, sessionParam, publicKeyParam } as const : undefined;
  return { profile, wire };
}

// The connector chooses the list in each tool response independently.
function collection(response: unknown, path: string | null): readonly unknown[] {
  const rows = path === null ? response : valueAt(response, path);
  return Array.isArray(rows) ? rows : refuse();
}

type SourcePolicy = Terminal['cli']['source'];
export type SavedSource = Readonly<{ resource_id: string; account_id: string }>;

// Authenticate the complete result before restricting display to a saved binding.
// An unrelated label cannot veto that binding or reach the review surface.
export function terminalSources(policy: SourcePolicy, sources: readonly Source[], response: unknown, saved?: SavedSource) {
  const rows = collection(response, policy.list);
  if (new Set(sources.map(source => source.id)).size !== sources.length)
    throw new DiscoveryFailure('SOURCE_IDENTITY_INVALID');
  const authenticated = sources.map(({ id, account_id }) => {
    const matches = rows.filter(row => identity(row, policy) === id);
    if (!account_id || !validId(id, policy) || matches.length !== 1 || valueAt(matches[0], policy.account) !== account_id)
      throw new DiscoveryFailure('SOURCE_IDENTITY_INVALID');
    return { id, account_id, row: matches[0] };
  });
  return authenticated
    .filter(({ id, account_id }) => !saved || (id === saved.resource_id && account_id === saved.account_id))
    .map(({ id, account_id, row }): Source => {
      const ids = [id, account_id];
      const label = displayName(valueAt(row, policy.label), ids);
      if (!label) throw new DiscoveryFailure('SOURCE_DISPLAY_UNSAFE');
      const account = policy.accountLabel && displayName(valueAt(row, policy.accountLabel), ids);
      return { id, account_id, label, ...(account ? { account_label: account } : {}) };
    });
}

export function terminalSource(policy: SourcePolicy, source: Source, response: unknown): Source {
  return terminalSources(policy, [source], response)[0];
}

// Only the projected public rows reach a handler. Check its result against
// the same independent projection before returning a field to the writer.
export function publicRead(policy: Terminal['cli'], id: string, response: unknown) {
  if (!validId(id, policy.source)) return refuse();
  const candidates = collection(response, policy.outputList);
  const projections = Object.entries(policy.outputs).map(([type, group]) => 'fields' in group
    ? Object.entries(group.fields).map(([field, rule]) => ({ type, field, rule }))
    : [{ type, field: undefined, rule: group }]).flat();
  const outputs = projections.map(({ type, field, rule }) => {
    if ('template' in rule) return { type, field, value: rule.template.replaceAll('{resource}', id) };
    const rows = candidates.filter(row => matches(row, rule.match));
    const value = valueAt(rows[0], rule.key);
    if (rows.length !== 1 || typeof value !== 'string' || !new RegExp(rule.pattern).test(value)) return refuse();
    return { type, field, value, row: { ...rule.match, [rule.key]: value } };
  });
  return {
    response: outputs.flatMap(output => output.row ? [output.row] : []),
    check: (type: string | undefined, value: string, field?: string) => {
      const projection = outputs.find(item => item.type === type && (item.field === undefined || item.field === field));
      if (!value || projection?.value !== value) refuse();
    },
  };
}
