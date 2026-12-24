import { DiscoveryFailure } from './discoveryFailure';
import { terminalProof, terminalSources, publicRead, type SavedSource } from './terminalCapability';
import { validId } from './transportPolicy';
import { createHash } from 'node:crypto';
import { readdirSync, lstatSync, readFileSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { getGlobalCapyDir } from '../config/globalConfig';
import { type Location, type Mode } from '../connectors/retrievalEngine';
import { type Mapping } from '../connectors/connectorManifest';
import { operationRunner, type Portable } from './exercise';
import { terminalLogin, type Challenge } from './toolLogin';

export type Scope = Readonly<{
  binding: Location;
  id: string;
  hash: string;
  version: number;
  mode: Mode | 'configure';
  fields: readonly Mapping[];
}>;
type Grant = Readonly<{
  scope: Scope;
  access: string;
  tool: string;
  version: string;
  file: string;
  sha256: string;
  expires: number;
  challenge: Challenge;
  env: Readonly<Record<string, string>>;
  login: readonly string[];
  discover: readonly string[];
  read: readonly string[];
}>;
type Resource = import('./configuration').Source;
const refuse = (): never => {
  throw new Error('RUNNER_UNAVAILABLE');
};
function ownerPath(path: string, dir = false) {
  const stat = lstatSync(path);
  if (
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    realpathSync(path) !== path ||
    (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > 8192)
  )
    refuse();
}

// The reviewed executable, argument templates and permission to use them
// live only on the customer's machine. A downloaded artifact cannot grant access.
export function localGrant(scope: Scope) {
  if (!/^[a-f0-9]{64}$/.test(scope.hash)) return refuse();
  const dir = join(getGlobalCapyDir(), 'runner-grants');
  ownerPath(dir, true);
  const specific = scope.hash + '.' + scope.id + '.json';
  const path = join(dir, readdirSync(dir).includes(specific) ? specific : scope.hash + '.json');
  ownerPath(path);
  const grant = JSON.parse(readFileSync(path, 'utf8')) as Grant;
  if (
    !isDeepStrictEqual(scope, grant.scope) ||
    !Number.isSafeInteger(grant.expires) ||
    grant.expires <= Date.now() ||
    !isAbsolute(grant.file) ||
    realpathSync(grant.file) !== grant.file ||
    !/^[a-f0-9]{64}$/.test(grant.sha256)
  )
    return refuse();
  const binary = lstatSync(grant.file);
  if (
    !binary.isFile() ||
    binary.mode & 0o022 ||
    ![0, process.getuid?.()].includes(binary.uid) ||
    createHash('sha256').update(readFileSync(grant.file)).digest('hex') !== grant.sha256
  )
    return refuse();
  return grant;
}

// Only local grants nominate alternatives. A server listing cannot expand
// the user's grant or cause an unapproved program to execute.
export function grantedAlternatives(scope: Scope): readonly string[] {
  if (scope.mode !== 'edit') return [];
  const dir = join(getGlobalCapyDir(), 'runner-grants');
  ownerPath(dir, true);
  const prefix = scope.hash + '.';
  return readdirSync(dir).flatMap(name => {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) return [];
    const id = name.slice(prefix.length, -5);
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) || id === scope.id) return [];
    try {
      localGrant({ ...scope, id });
      return [id];
    } catch {
      return [];
    }
  }).toSorted().slice(0, 9);
}

export function approvedArgs(expected: readonly string[], request: unknown, tool: string, resource?: string) {
  if (resource !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(resource)) return refuse();
  const args = expected.map((arg) => (resource ? arg.replaceAll('{resource}', resource) : arg));
  if (
    !request ||
    typeof request !== 'object' ||
    !('tool' in request) ||
    request.tool !== tool ||
    !('args' in request) ||
    !isDeepStrictEqual(args, request.args) ||
    !args.length
  )
    return refuse();
  return args;
}

export async function localTool(release: Portable, scope: Scope) {
  const grant = localGrant(scope);
  const { spec } = release;
  const route = spec.access.find((a) => a.id === grant.access);
  if (
    release.hash !== scope.hash ||
    spec.version !== scope.version ||
    route?.method !== 'cli' ||
    route.tool !== grant.tool ||
    route.auth !== 'tool_login' ||
    !spec.tools.some((t) => t.name === grant.tool && t.exact === grant.version) ||
    (scope.mode === 'configure'
      ? scope.fields.length !== 0
      : spec.fields.some((f) => f.exposure !== 'public')) ||
    !scope.fields.every((m) => spec.fields.some((f) => f.field === m.field))
  )
    return refuse();
  const { profile, wire } = terminalProof(spec, grant, release.hash);
  const invoke = await operationRunner(release);
  const login = invoke('discover', grant.access, { phase: 'login' });
  const args = approvedArgs(grant.login, login, grant.tool);
  if (
    !login ||
    typeof login !== 'object' ||
    !('challenge' in login) ||
    login.challenge !== grant.challenge.base ||
    !('reply' in login) ||
    login.reply !== 'sealed_verification_code'
  )
    return refuse();
  const discoverArgs = approvedArgs(
    grant.discover,
    invoke('discover', grant.access, { phase: 'request' }),
    grant.tool,
  );
  const home = mkdtempSync(join(tmpdir(), 'capy-run-'));
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  const launch = {
    file: grant.file,
    cwd: home,
    env: {
      ...Object.fromEntries(Object.entries(grant.env).map(([k, v]) => [k, v.replaceAll('{home}', home)])),
      HOME: home,
      PATH: '/usr/bin:/bin',
      TMPDIR: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      TERM: 'xterm-256color',
      DO_NOT_TRACK: '1',
    },
  };
  const check = () => {
    if (!isDeepStrictEqual(grant, localGrant(scope))) refuse();
  };
  const execute = (argv: readonly string[]) => {
    check();
    const result = spawnSync(launch.file, argv, {
      ...launch,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
      maxBuffer: 1048576,
      shell: false,
    });
    if (result.status !== 0) return refuse();
    return JSON.parse(result.stdout) as unknown;
  };
  const discover = (saved?: SavedSource) => {
    const response = (() => {
      try {
        return execute(discoverArgs);
      } catch {
        throw new DiscoveryFailure('DISCOVERY_TOOL_FAILED');
      }
    })();
    try {
      const rows = invoke('discover', grant.access, { phase: 'response', response }) as readonly Resource[];
      if (rows.length > 50 || rows.some(r => r.label.length > 200)) return refuse();
      return terminalSources(profile.cli.source, rows, response, saved);
    } catch (error) {
      if (error instanceof DiscoveryFailure) throw error;
      throw new DiscoveryFailure('DISCOVERY_RESPONSE_INVALID');
    }
  };
  const read = (id: string) => {
    if (scope.mode === 'configure') return refuse();
    if (!validId(id, profile.cli.source)) return refuse();
    const resource = { id };
    const request = invoke('read', grant.access, { phase: 'request', resource });
    const result = execute(approvedArgs(grant.read, request, grant.tool, id));
    const { response, check: checkOutput } = publicRead(profile.cli, id, result);
    const output = invoke('read', grant.access, { phase: 'response', resource, response }) as Readonly<
      Record<string, string>
    >;
    return scope.fields.map(({ field, variable }) => {
      const value = output[field];
      if (!Object.hasOwn(output, field) || !value || /[\r\n\0]/.test(value)) return refuse();
      checkOutput(spec.fields.find(f => f.field === field)?.type, value, field);
      return { field, variable, value };
    });
  };
  return {
    check,
    expires: grant.expires,
    cleanup,
    discover,
    read,
    login: (run: Parameters<typeof terminalLogin>[4], deadline: number, valid: () => Promise<void>) =>
      terminalLogin(launch, args, grant.challenge, spec.service, run, deadline, async () => {
        await valid();
        check();
      }, wire, profile.params, profile.pairing),
  };
}
