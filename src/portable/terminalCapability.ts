import { isDeepStrictEqual } from 'node:util';
import type { Spec } from './definition';
import type { Source } from './configuration';
import type { localGrant } from './localTool';
import { displayName } from './sourceIdentity';

type Grant = ReturnType<typeof localGrant>;
const refuse = (): never => { throw Error('RUNNER_UNAVAILABLE'); };

// This is a trusted transport, independent of package identity. Adding a
// connector using it must not add a service to either client's allowlist.
export const terminalCapability = {
  scope: 'runner:terminal-pairing',
  tool: 'supabase',
  version: '3.6.0',
  challenge: {
    base: 'https://supabase.com/dashboard/cli/login', session: 'session_id', publicKey: 'public_key',
  },
  login: ['login', '--name', 'Capy', '--no-browser'],
  discover: ['projects', 'list', '--output', 'json'],
  read: ['projects', 'api-keys', '--remote={resource}', '--output', 'json'],
} as const;

export function terminalRoute(spec: Spec, access: string) {
  const ops = spec.operations.filter(op => op.access.includes(access));
  const policy = terminalCapability;
  if (!spec.operations.some(op => op.scopes.includes(policy.scope))) return 'legacy';
  if (spec.access.length !== 1 || spec.operations.length !== ops.length) return 'unsupported';
  const route = spec.access.find(a => a.id === access);
  const discover = ops.find(op => op.verb === 'discover');
  const read = ops.find(op => op.verb === 'read');
  return route?.method === 'cli' && route.auth === 'tool_login' && route.tool === policy.tool &&
    spec.tools.some(tool => tool.name === policy.tool && tool.exact === policy.version) &&
    spec.hosts.includes(new URL(policy.challenge.base).hostname) &&
    ops.length === 2 && ops.every(op => op.resource === 'project') &&
    discover?.fields.length === 0 && discover.scopes.length === 2 && discover.scopes.includes('projects:read') &&
    !!read && isDeepStrictEqual(read.scopes, ['secrets:read']) &&
    spec.fields.every(f => f.exposure === 'public' && ['url', 'publishable'].includes(f.type)) &&
    read.fields.length > 0 && read.fields.every(id => spec.fields.some(f => f.field === id))
    ? 'terminal-pairing' : 'unsupported';
}

export function terminalProof(spec: Spec, grant: Pick<Grant, 'access' | 'challenge' | 'login' |
    'discover' | 'read' | 'tool' | 'version'>, hash: string) {
  const route = terminalRoute(spec, grant.access);
  if (route === 'legacy') return;
  const { challenge, login, discover, read, tool, version } = terminalCapability;
  if (route === 'unsupported' || grant.tool !== tool || grant.version !== version ||
      !isDeepStrictEqual(grant.challenge, challenge) || !isDeepStrictEqual(grant.login, login) ||
      !isDeepStrictEqual(grant.discover, discover) || !isDeepStrictEqual(grant.read, read)) return refuse();
  return { protocol: route, tool, hash, endpoint: challenge.base,
    sessionParam: challenge.session, publicKeyParam: challenge.publicKey } as const;
}

// A script may narrow discovery, never invent account membership or use
// unrelated response fields as labels. Copy approved display fields only.
export function projectSource(source: Source, response: unknown): Source {
  if (!Array.isArray(response) || !source.account_id || !/^[a-z]{20}$/.test(source.id)) return refuse();
  const matches = response.filter(row => row && (row.ref ?? row.id) === source.id);
  if (matches.length !== 1 || matches[0].organization_id !== source.account_id) return refuse();
  const ids = [source.id, source.account_id];
  const label = displayName(matches[0].name, ids);
  const account = displayName(matches[0].organization_name, ids);
  if (!label) return refuse();
  return { id: source.id, account_id: source.account_id, label, ...(account ? { account_label: account } : {}) };
}

// The tool may also return private credentials. Only the single public row
// may cross into a package, and its result must match the selected project.
export function publicProjectRead(id: string, response: unknown) {
  if (!/^[a-z]{20}$/.test(id) || !Array.isArray(response)) return refuse();
  const keys = response.filter(row => row?.type === 'publishable');
  const key = keys[0]?.api_key;
  if (keys.length !== 1 || typeof key !== 'string' || !/^sb_publishable_[a-zA-Z0-9_-]{20,256}$/.test(key))
    return refuse();
  return {
    response: [{ type: 'publishable', api_key: key }],
    check: (type: string | undefined, value: string) => {
      const expected = type === 'publishable' ? key : type === 'url' ? 'https://' + id + '.supabase.co' : undefined;
      if (!expected || value !== expected) refuse();
    },
  };
}
