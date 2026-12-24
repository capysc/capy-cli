import { validInputs, type InputRule } from './inputRules';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { connectorRelease } from '../config/connectorRelease';
import type { PairingRules } from '../conversation/terminalPairing';
import type { Spec } from './definition';

type Strings = readonly string[];
type MapOf<T> = Readonly<Record<string, T>>;
type Tests = MapOf<string | number | boolean>;
type Identity = Readonly<{ ids: Strings; idPattern: string; label: string }>;
type Common = Readonly<{
  id: string; provider: string; services: Strings; tool: string; exact: string; endpoint: string;
  publicResources: Strings;
  resource: string; discover: Strings; read: Strings; types: Strings;
  legacy?: Readonly<{ service: string; panel?: string }>;
}>;
type Output = Readonly<{ template: string }> | Readonly<{ match: Tests; key: string; pattern: string }>;
export type Terminal = Common & Readonly<{
  protocol: 'terminal-pairing'; exposure: 'public';
  pairing: PairingRules;
  sessionParam: string; publicKeyParam: string; params: MapOf<string>;
  cli: Readonly<{
    login: Strings; discover: Strings; read: Strings;
    executables: MapOf<string>;
    env: MapOf<string>;
    outputList: string | null;
    source: Identity & Readonly<{ account: string; accountLabel?: string; list: string | null }>;
    outputs: MapOf<Output | Readonly<{ fields: MapOf<Output> }>>;
  }>;
}>;
export type OAuth = Common & Readonly<{
  inputs: readonly InputRule[];
  clientIdPattern: string;
  protocol: 'oauth-pkce'; exposure: 'server'; scope: string; inspect: Strings | null;
  issuance?: Readonly<{ scopes: Strings }>;
  cli: Readonly<{
    authentication: Readonly<{
      issuer: string; refresh: 'required' | 'none'; scope: 'required' | 'optional'; clientClaim: 'required' | 'optional';
    }>;
    errors?: Readonly<{ paths: Strings; codes: MapOf<'scope' | 'denied' | 'permission' | 'expired'> }>;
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

function validOutput(rule: Output) {
  if ('template' in rule) {
    const url = new URL(rule.template);
    return rule.template.includes('{resource}') && url.protocol === 'https:' && !url.username && !url.password;
  }
  return tests(rule.match) && Object.keys(rule.match).length > 0 && text(rule.key) && pattern(rule.pattern);
}

// The reviewed profile fixes the endpoint order. A connector may not
// reinterpret the registration destination as the token or revocation endpoint.
export function oauthLogin(login: Strings) {
  const [registration, exchange, revocation, keyset, permission, ...paths] = login;
  if (![registration, exchange, revocation, keyset, permission].every(text) ||
      !/^[a-zA-Z0-9._:-]{1,80}$/.test(permission) || !paths.length || !unique(paths) ||
      !paths.every(path => /^[a-zA-Z_][a-zA-Z0-9_.]{0,63}$/.test(path))) return refuse();
  return { registration, exchange, revocation, keyset, permission, paths } as const;
}

// Public projection is limited independently of the connector. A server
// destination may receive any non-secret scalar. Secrets require separate authority.
const supportedOutput = (type: string, exposure: unknown) =>
  type === 'url' || type === 'publishable' || (exposure === 'server' && (type === 'text' || type === 'email'));

function validProfile(p: Profiles[number]) {
  const { source, login } = p.cli;
  const url = new URL(p.endpoint);
  if (url.protocol !== 'https:' || url.origin + url.pathname !== p.endpoint ||
      ![p.id, p.provider, p.tool, p.exact, p.resource, source.label].every(text) ||
      ![p.services, p.discover, p.read, p.types, login, source.ids].every(strings) ||
      ![p.services, p.discover, p.read, p.types, source.ids].every(unique) || !pattern(source.idPattern) ||
      (p.legacy && (!text(p.legacy.service) || (p.legacy.panel !== undefined &&
        (!/^access\.[a-z][a-z0-9_-]*$/.test(p.legacy.panel) ||
         ['access.guided','access.tool-login','access.oauth-pkce','access.device'].includes(p.legacy.panel)))))) return false;
  if (!p.types.every(type => supportedOutput(type, p.exposure))) return false;
  if (p.protocol === 'terminal-pairing') {
    const { outputs, env, outputList, executables } = p.cli;
    if (!record(executables) || !Object.keys(executables).length ||
        Object.entries(executables).some(([platform, hash]) =>
          !/^[a-z0-9]+-[a-z0-9]+$/.test(platform) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) return false;
    const { sessionPattern, publicKeyPattern, replyPattern } = p.pairing;
    const listPath = (path: string | null) => path === null ||
      (text(path) && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(path));
    if (![sessionPattern, publicKeyPattern, replyPattern].every(rule =>
      pattern(rule) && rule.length <= 256 && /^\^[\x20-\x7e]+\$$/.test(rule) &&
      !/\\[1-9]|\(\?(?!:)/.test(rule) && !new RegExp(rule, 'u').test('')) ||
      !listPath(outputList) || !listPath(p.cli.source.list) ||
      !record(env) || !Object.entries(env).every(([name, value]) =>
        /^[A-Z][A-Z0-9_]{0,127}$/.test(name) && !/^(?:LD_|DYLD_|NODE_|BASH_|PYTHON|GIT_|SSH_|HOME$|PATH$|ENV$|TMPDIR$|XDG_|TERM$)/.test(name) &&
        typeof value === 'string' && /^(?:[01]|\{home\}(?:\/[A-Za-z0-9_.-]+)*)$/.test(value) &&
        !value.split('/').includes('..'))) return false;
    return p.exposure === 'public' &&
      !('issuance' in p) && !('inspect' in p) && !('inputs' in p) && [p.sessionParam,p.publicKeyParam,p.cli.source.account].every(text) &&
      p.sessionParam !== p.publicKeyParam && record(p.params) && Object.values(p.params).every(text) &&
      [p.sessionParam, p.publicKeyParam, ...Object.keys(p.params)].every(key => /^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(key)) &&
      ![p.sessionParam,p.publicKeyParam].some(k => Object.hasOwn(p.params,k)) &&
      [p.cli.discover,p.cli.read].every(strings) && p.cli.read.some(arg => arg.includes('{resource}')) &&
      record(outputs) && sameScopes(Object.keys(outputs),p.types) &&
      Object.values(outputs).every(group => 'fields' in group
        ? record(group.fields) && Object.keys(group.fields).length > 0 &&
          Object.entries(group.fields).every(([field, rule]) => text(field) && validOutput(rule))
        : validOutput(group));
  }
  if (p.protocol !== 'oauth-pkce' || p.exposure !== 'server' || p.legacy?.panel ||
      (p.inspect !== null && (!strings(p.inspect) || !unique(p.inspect))) ||
      !validInputs(p.inputs, p.types) || url.port || !/^\/[a-zA-Z0-9._~/-]*$/.test(url.pathname) ||
      !pattern(p.clientIdPattern) || p.clientIdPattern.length > 512 || !/^\^[\x20-\x7e]+\$$/.test(p.clientIdPattern) ||
      /\\[1-9]|\(\?(?!:)/.test(p.clientIdPattern) || new RegExp(p.clientIdPattern, 'u').test('') ||
      !record(p.cli.labels) || !Object.values(p.cli.labels).every(text)) return false;
  const { registration, exchange, revocation, keyset, permission, paths } = oauthLogin(login);
  if (permission !== p.scope || !Object.keys(p.cli.labels).every(path => paths.includes(path))) return false;
  const { authentication, errors, requests, issuance, source: rows } = p.cli;
  if (authentication.issuer !== url.origin || !['required','none'].includes(authentication.refresh) ||
      !['required','optional'].includes(authentication.scope) || !['required','optional'].includes(authentication.clientClaim))
    return false;
  if (errors !== undefined && (!strings(errors.paths) || !unique(errors.paths) || !record(errors.codes) ||
      !Object.values(errors.codes).every(reason => ['scope','denied','permission','expired'].includes(reason)))) return false;
  const local = (path: string) => path.startsWith(url.origin + '/') && !path.includes('#') &&
    new URL(path.replaceAll('{resource}', 'item')).href === path.replaceAll('{resource}', 'item');
  const verbs = p.inspect === null ? ['discover','read'] : ['discover','inspect','read'];
  if (![registration,exchange,revocation,keyset].every(local) || !sameScopes(Object.keys(requests), verbs) || !verbs.every(verb =>
      local(requests[verb]) && requests[verb].includes('{resource}') === (verb !== 'discover')) ||
      !text(rows.list) || ![rows.envelope,rows.required,rows.detail,rows.ready].every(tests) ||
      !Object.keys(rows.ready).length) return false;
  if (issuance === undefined) return p.issuance === undefined;
  const { replacement } = issuance;
  if (replacement !== undefined && (!record(replacement) || !text(replacement.operation) || !text(replacement.field))) return false;
  return !!p.issuance && strings(p.issuance.scopes) && unique(p.issuance.scopes) &&
    local(issuance.url) && text(issuance.result) &&
    record(issuance.body) && Object.values(issuance.body).every(text) && Object.values(issuance.body).includes('{resource}');
}

// The host supplies the separately reviewed connector release. There is
// no lookup in the checkout, package, user profile, or environment.
export function readProfiles(data: unknown): Profiles {
  try {
    if (!record(data) || data.version !== 1 || !Array.isArray(data.profiles)) return [];
    const profiles = data.profiles as Profiles;
    if (!profiles.every(validProfile) || !unique(profiles.map(p => p.id)) ||
        !unique(profiles.flatMap(p => p.legacy ? [p.legacy.service] : [])) ||
        !unique(profiles.flatMap(p => p.legacy?.panel ? [p.legacy.panel] : []))) return [];
    const classes = data.publicResources ?? [];
    if (!Array.isArray(classes) || classes.some(value => !text(value)) || !unique(classes)) return [];
    return profiles.map(profile => ({ ...profile, publicResources: classes }));
  } catch { return []; }
}
const release = connectorRelease?.policy;
export const installed = readProfiles(release);
const digest = release && createHash('sha256').update(JSON.stringify(release)).digest('hex');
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
    return (optIn ? p.services.includes(spec.service) : p.legacy?.service === spec.service) && route.tool === p.tool &&
      spec.tools.some(tool => tool.name === p.tool && tool.exact === p.exact) &&
      spec.hosts.includes(new URL(p.endpoint).hostname) && p.resource === discover.resource &&
      sameScopes(discover.scopes, scopes) && route.method === (p.protocol === 'terminal-pairing' ? 'cli' : 'api');
  });
  return found.length === 1 ? found[0] : undefined;
}
