import { DiscoveryFailure } from './discoveryFailure';
import { terminalProof, terminalSources, publicRead } from './terminalCapability';
import { validId } from './transportPolicy';
import type { Execution } from './runnerFor';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { type Location, type Mode } from '../connectors/retrievalEngine';
import { type Mapping } from '../connectors/connectorManifest';
import { operationRunner, type Portable } from './exercise';
import { terminalLogin } from './toolLogin';

export type Scope = Readonly<{
  binding: Location;
  id: string;
  hash: string;
  version: number;
  mode: Mode | 'configure';
  fields: readonly Mapping[];
}>;
type Resource = import('./configuration').Source;
const refuse = (): never => {
  throw new Error('RUNNER_UNAVAILABLE');
};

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

export async function localTool(release: Portable, scope: Scope, execution: Execution, file: string) {
  const { spec } = release;
  const { access, check, expires } = execution;
  check();
  const { profile, challenge, wire } = terminalProof(spec, access, release.hash);
  const { cli, tool } = profile;
  if (
    release.hash !== scope.hash ||
    spec.version !== scope.version ||
    (scope.mode === 'configure' ? scope.fields.length !== 0 : !scope.fields.length) ||
    !scope.fields.every((m) => spec.fields.some((f) => f.field === m.field))
  )
    return refuse();
  const invoke = await operationRunner(release);
  const login = invoke('discover', access, { phase: 'login' });
  const args = approvedArgs(cli.login, login, tool);
  if (!isDeepStrictEqual(login, { tool, args, challenge: challenge.base, reply: 'sealed_verification_code' }))
    return refuse();
  const discoverArgs = approvedArgs(cli.discover, invoke('discover', access, { phase: 'request' }), tool);
  const home = mkdtempSync(join(tmpdir(), 'capy-run-'));
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  const launch = {
    file,
    cwd: home,
    env: {
      ...Object.fromEntries(Object.entries(cli.env).map(([k, v]) => [k, v.replaceAll('{home}', home)])),
      HOME: home,
      PATH: '/usr/bin:/bin',
      TMPDIR: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      TERM: 'xterm-256color',
      DO_NOT_TRACK: '1',
    },
  };
  const execute = (argv: readonly string[], discovery = false) => {
    check();
    const result = spawnSync(launch.file, argv, {
      ...launch,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
      maxBuffer: 1048576,
      shell: false,
    });
    check();
    // A stopped or expired flow is a scope failure. Only classify tool
    // output after the live flow and binary checks above have succeeded.
    try {
      if (result.status !== 0) return refuse();
      return JSON.parse(result.stdout) as unknown;
    } catch {
      if (discovery) throw new DiscoveryFailure('DISCOVERY_TOOL_FAILED');
      return refuse();
    }
  };
  const discover = () => {
    const response = execute(discoverArgs, true);
    try {
      const rows = invoke('discover', access, { phase: 'response', response }) as readonly Resource[];
      if (rows.length > 50) return refuse();
      return terminalSources(profile.cli.source, rows, response);
    } catch (error) {
      if (error instanceof DiscoveryFailure) throw error;
      throw new DiscoveryFailure('DISCOVERY_RESPONSE_INVALID');
    }
  };
  const read = (id: string) => {
    if (scope.mode === 'configure') return refuse();
    if (!validId(id, profile.cli.source)) return refuse();
    const resource = { id };
    const request = invoke('read', access, { phase: 'request', resource });
    const result = execute(approvedArgs(cli.read, request, tool, id));
    const { response, check: checkOutput } = publicRead(profile.cli, id, result);
    const output = invoke('read', access, { phase: 'response', resource, response }) as Readonly<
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
    expires,
    cleanup,
    discover,
    read,
    login: (run: Parameters<typeof terminalLogin>[4], deadline: number, valid: () => Promise<void>) =>
      terminalLogin(launch, args, challenge, spec.service, run, deadline, async () => {
        await valid();
        check();
      }, wire, profile.params, profile.pairing),
  };
}
