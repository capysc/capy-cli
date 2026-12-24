import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import release from '../config/transportPolicy.json';
import type { Spec } from './definition';

type Strings = readonly string[];
type MapOf<T> = Readonly<Record<string, T>>;
type Tests = MapOf<string | number | boolean>;
type Identity = Readonly<{ ids: Strings; idPattern: string; label: string }>;
type Common = Readonly<{
  id: string; provider: string; tool: string; exact: string; endpoint: string;
  resource: string; discover: Strings; read: Strings; types: Strings;
  label?: string;
  discovery?: Readonly<{ env: Strings; packages: MapOf<Strings> }>;
  legacy?: Readonly<{ service: string; panel?: string }>;
}>;
type Output = Readonly<{ template: string }> | Readonly<{ match: Tests; key: string; pattern: string }>;
export type Terminal = Common & Readonly<{
  protocol: 'terminal-pairing'; exposure: 'public';
  sessionParam: string; publicKeyParam: string; params: MapOf<string>;
  cli: Readonly<{
    login: Strings; discover: Strings; read: Strings;
    source: Identity & Readonly<{ account: string; accountLabel?: string }>;
    outputs: MapOf<Output>;
  }>;
}>;
export type OAuth = Common & Readonly<{
  protocol: 'oauth-pkce'; exposure: 'server'; scope: string; inspect: Strings;
  issuance?: Readonly<{ scopes: Strings }>;
  cli: Readonly<{
    login: Strings; labels: MapOf<string>; requests: MapOf<string>;
    source: Identity & Readonly<{ list: string; envelope: Tests; detail: Tests; required: Tests; ready: Tests }>;
    issuance?: Readonly<{
      url: string; body: MapOf<string>; result: string;
      replacement?: Readonly<{ operation: string; field: string }>;
    }>;
  }>;
}>;
export type Profiles = readonly (Terminal | OAuth)[];
export const refuse = (): never => { throw Error('RUNNER_UNAVAILABLE'); };
const unique = (items: Strings) => new Set(items).size === items.length;
export const sameScopes = (actual: Strings, expected: Strings) =>
  actual.length === expected.length && unique(actual) && unique(expected) && expected.every(s => actual.includes(s));
export const valueAt = (input: unknown, path: string) => path.split('.').reduce<unknown>((data, key) =>
  data && typeof data === 'object' && Object.hasOwn(data, key) ? (data as MapOf<unknown>)[key] : undefined, input);
export const matches = (input: unknown, tests: Tests) => Object.entries(tests)
  .every(([key, value]) => isDeepStrictEqual(valueAt(input, key), value));
export const identity = (data: unknown, source: Identity) =>
  source.ids.map(path => valueAt(data, path)).find(value => value != null);
export const validId = (id: unknown, source: Identity): id is string => typeof id === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) && new RegExp(source.idPattern).test(id);
export const marked = (spec: Spec, protocol: 'terminal-pairing' | 'oauth-pkce') =>
  spec.operations.some(op => op.scopes.includes('runner:' + protocol));
export const hasMarker = (spec: Spec) => marked(spec, 'terminal-pairing') || marked(spec, 'oauth-pkce');

const text = (value: unknown) => typeof value === 'string' && !!value.trim();
const strings = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(text);
const record = (value: unknown): value is MapOf<unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const pattern = (value: string) => text(value) && value.startsWith('^') && value.endsWith('$') && !!new RegExp(value);
const tests = (value: unknown) => record(value) && Object.values(value).every(v =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean');

function validProfile(p: Profiles[number]) {
  const { source, login } = p.cli;
  const url = new URL(p.endpoint);
  if (url.protocol !== 'https:' || url.origin + url.pathname !== p.endpoint ||
      ![p.id, p.provider, p.tool, p.exact, p.resource, source.label].every(text) ||
      ![p.discover, p.read, p.types, login, source.ids].every(strings) ||
      ![p.discover, p.read, p.types, source.ids].every(unique) || !pattern(source.idPattern) ||
      (p.legacy && (!text(p.legacy.service) || (p.legacy.panel !== undefined &&
        (!/^access\.[a-z][a-z0-9_-]*$/.test(p.legacy.panel) ||
         ['access.guided','access.tool-login','access.oauth-pkce','access.device'].includes(p.legacy.panel)))))) return false;
  if (p.discovery !== undefined && (!text(p.label) || !strings(p.discovery.env) ||
      !p.discovery.env.every(prefix => /^\^[A-Z][A-Z0-9_]*_$/.test(prefix)) ||
      !record(p.discovery.packages) || !Object.values(p.discovery.packages).every(strings))) return false;
  if (p.protocol === 'terminal-pairing') {
    const { outputs } = p.cli;
    return p.exposure === 'public' && p.types.every(type => ['url','publishable'].includes(type)) &&
      !('issuance' in p) && [p.sessionParam,p.publicKeyParam,p.cli.source.account].every(text) &&
      p.sessionParam !== p.publicKeyParam && record(p.params) && Object.values(p.params).every(text) &&
      ![p.sessionParam,p.publicKeyParam].some(k => Object.hasOwn(p.params,k)) &&
      [p.cli.discover,p.cli.read].every(strings) && p.cli.read.some(arg => arg.includes('{resource}')) &&
      record(outputs) && sameScopes(Object.keys(outputs),p.types) &&
      Object.values(outputs).every(rule => 'template' in rule
        ? rule.template.includes('{resource}') && new URL(rule.template).protocol === 'https:'
        : tests(rule.match) && Object.keys(rule.match).length && text(rule.key) && pattern(rule.pattern));
  }
  if (p.protocol !== 'oauth-pkce' || p.exposure !== 'server' || p.legacy?.panel ||
      !p.types.every(type => ['email','text'].includes(type)) || !strings(p.inspect) ||
      !text(p.scope) || login[4] !== p.scope || login.length < 6 ||
      !record(p.cli.labels) || !Object.values(p.cli.labels).every(text) ||
      !Object.keys(p.cli.labels).every(path => login.slice(5).includes(path))) return false;
  const { requests, issuance, source: rows } = p.cli;
  const local = (path: string) => path.startsWith(url.origin + '/') && !path.includes('#') &&
    new URL(path.replaceAll('{resource}', 'item')).href === path.replaceAll('{resource}', 'item');
  if (!login.slice(0,4).every(local) || !['discover','inspect','read'].every(verb =>
      local(requests[verb]) && requests[verb].includes('{resource}') === (verb !== 'discover')) ||
      !text(rows.list) || ![rows.envelope,rows.required,rows.detail,rows.ready].every(tests) ||
      !Object.keys(rows.ready).length) return false;
  if (!issuance) return p.issuance === undefined;
  return strings(p.issuance?.scopes) && local(issuance.url) && text(issuance.result) &&
    record(issuance.body) && Object.values(issuance.body).every(text) && Object.values(issuance.body).includes('{resource}');
}

// The installer supplies the separately reviewed connector release. There is
// no lookup in the checkout, package, user profile, or environment.
export function readProfiles(data: unknown): Profiles {
  try {
    if (!record(data) || data.version !== 1 || !Array.isArray(data.profiles)) return [];
    const profiles = data.profiles as Profiles;
    if (!profiles.every(validProfile) || !unique(profiles.map(p => p.id)) ||
        !unique(profiles.flatMap(p => p.legacy ? [p.legacy.service] : [])) ||
        !unique(profiles.flatMap(p => p.legacy?.panel ? [p.legacy.panel] : []))) return [];
    return profiles;
  } catch { return []; }
}
export const installed = readProfiles(release);
const digest = createHash('sha256').update(JSON.stringify(release)).digest('hex');
export const approvedPolicy = (spec: Spec, pin: unknown) =>
  (!hasMarker(spec) && !spec.access.some(route => route.auth === 'tool_login')) || (installed.length > 0 && pin === digest);

// Resolve authority before considering read fields or effects. A handler
// cannot use a later operation to disambiguate two possible login targets.
export function candidate(spec: Spec, access: string, profiles: Profiles) {
  const route = spec.access.find(a => a.id === access);
  const discover = spec.operations.find(op => op.verb === 'discover' && op.access.includes(access));
  const optIn = hasMarker(spec);
  if (route?.auth !== 'tool_login' || !discover || discover.fields.length ||
      (optIn && (spec.access.length !== 1 || spec.operations.some(op => !sameScopes(op.access, [access]))))) return;
  const found = profiles.filter(p => {
    const explicit = p.protocol === 'oauth-pkce' ? 'oauth:' + p.scope : undefined;
    const scopes = [...p.discover, ...(optIn ? ['runner:' + p.protocol] : []),
      ...(explicit && discover.scopes.includes(explicit) ? [explicit] : [])];
    return (optIn || p.legacy?.service === spec.service) && route.tool === p.tool &&
      spec.tools.some(tool => tool.name === p.tool && tool.exact === p.exact) &&
      spec.hosts.includes(new URL(p.endpoint).hostname) && p.resource === discover.resource &&
      sameScopes(discover.scopes, scopes) && route.method === (p.protocol === 'terminal-pairing' ? 'cli' : 'api');
  });
  return found.length === 1 ? found[0] : undefined;
}
