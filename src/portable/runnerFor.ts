import { terminalRoute } from './terminalCapability';
import { oauthRoute } from './oauthCapability';
import { guidedEntry } from './guidedEntry';
import { oauthTool } from './oauthTool';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { apiTool, type ApiHost } from './apiTool';
import type { Portable } from './exercise';
import { localGrant, localTool, type Scope } from './localTool';

type Request = ReturnType<ApiHost['expected']>;
type Policy = Readonly<{
  account: string;
  requests: Readonly<Record<string, Request>>;
  savedFields?: readonly string[];
  parameters: Readonly<Record<string, string>>;
}>;
const refuse = (): never => { throw Error('RUNNER_UNAVAILABLE'); };
const valid = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s);

// A private, digest-pinned customer runner supplies an already authenticated
// API session. Provider programs never receive this executable or its session.
// Re-read the private grant at every call, including after a Keep decision.
export async function runnerFor(release: Portable, scope: Scope) {
  const grant = localGrant(scope);
  const route = release.spec.access.find(a => a.id === grant.access);
  if (terminalRoute(release.spec, grant.access) === 'unsupported' ||
      oauthRoute(release.spec, grant.access) === 'unsupported') return refuse();
  if (route?.method === 'browser') return guidedEntry(release,scope,grant);
  if (route?.method !== 'api') return localTool(release, scope);
  if (route.auth === 'tool_login') return oauthTool(release, scope, grant);
  if (scope.version !== release.spec.version || scope.hash !== release.hash ||
      route.auth !== 'ambient' || !('api' in grant) || !grant.api ||
      (scope.mode === 'configure' ? scope.fields.length !== 0 : scope.fields.length === 0)) return refuse();
  const policy = grant.api as Policy;
  if (!valid(policy.account) || !policy.requests || !policy.parameters ||
      scope.fields.some(m => !release.spec.fields.some(f => f.field === m.field) ||
        /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_|EXPO_PUBLIC_|NUXT_PUBLIC_)/.test(m.variable))) return refuse();
  const check = () => {
    if (!isDeepStrictEqual(localGrant(scope), grant)) refuse();
  };
  const call = (action: string, data: unknown) => {
    check();
    const result = spawnSync(grant.file, [], {
      cwd: dirname(grant.file), env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8',
      input: JSON.stringify({ action, scope, account: policy.account, data }),
      stdio: ['pipe', 'pipe', 'ignore'], timeout: 20000, maxBuffer: 1048576, shell: false,
    });
    if (result.status !== 0) return refuse();
    const parse = (): unknown => {
      try { return JSON.parse(result.stdout); } catch { return refuse(); }
    };
    const reply = parse();
    if (!reply || typeof reply !== 'object' || !('account' in reply) ||
        reply.account !== policy.account || !('result' in reply)) return refuse();
    return reply.result;
  };
  const host: ApiHost = {
    access: route.id, account: policy.account, hash: scope.hash, parameters: policy.parameters, check,
    savedFields: Array.isArray(policy.savedFields) ? policy.savedFields : [],
    login: async (_flow, _deadline, validate) => {
      await validate();
      return call('session', null) === true;
    },
    expected: (operation, resource) => {
      if (!Object.hasOwn(policy.requests, operation)) return refuse();
      const template = policy.requests[operation];
      const bind = (value: string) => value.includes('{resource}')
        ? (valid(resource?.id) ? value.replaceAll('{resource}', resource.id) : refuse()) : value;
      return {
        method: template.method, url: bind(template.url),
        ...(template.body ? { body: Object.fromEntries(Object.entries(template.body).map(([k,v]) => [k,bind(v)])) } : {}),
      };
    },
    request: async request => call('request', request),
    saved: async (resource, field) => {
      const value = call('saved', { resource, field });
      return value === null || (typeof value === 'string' && value.length > 0) ? value : refuse();
    },
    seal: async (resource, field, value) => {
      if (call('seal', { resource, field, value }) !== true) refuse();
    },
  };
  return { ...await apiTool(release, host, scope.fields), expires: grant.expires, cleanup: () => undefined };
}
