/**
 * Routing `capy deploy <target> --discover [--plan <file>] [--confirm <plan_id>] [--base-url <url>]`
 * (CAP-703), shared by both entrypoints (`index.ts`, `index-dev.ts`) so they cannot drift.
 *
 * Validate flags against the selected operation before any sync or API request.
 */
import { discoveryProvider, discoveryProviders } from './providers';
import { CapyError, ERROR_CODES } from '../../types/index';
import { conflictFlagsOrExit, type RawConflictFlags } from '../../sync/conflicts';
import { gateFirst } from '../../sync/gate';

export interface DeployDiscoverFlags {
  readonly discover?: boolean;
  readonly plan?: string;
  readonly confirm?: string;
  readonly baseUrl?: string;
  readonly key?: string;
}

function printRefusal(code: string, error: string): number {
  console.log(JSON.stringify({ ok: false, code, error }, null, 2));
  return 1;
}

/** The exit code when these flags were a discovery run (or a refusal of one), `undefined` when they were not. */
export async function routeDeployDiscover(
  target: string | undefined,
  flags: DeployDiscoverFlags,
  dryRun: boolean,
  devMode: boolean,
  conflictFlags: RawConflictFlags = {},
): Promise<number | undefined> {
  const discovering = flags.discover === true;
  const discoverOnly = flags.plan !== undefined || flags.confirm !== undefined || flags.baseUrl !== undefined;
  if (!discovering && !discoverOnly) return undefined;
  if (!discovering) {
    return printRefusal(ERROR_CODES.INVALID_FORMAT, '--plan, --confirm and --base-url need --discover.'); // COPY-FLAG
  }
  const found = await (target === undefined ? Promise.resolve(undefined) : discoveryProvider(target, devMode)).then(
    provider => ({ ok: true as const, provider }),
    (error: unknown) => ({ ok: false as const, error }));
  if (!found.ok) {
    if (!(found.error instanceof CapyError)) throw found.error;
    return printRefusal(found.error.code, `Capy could not check how to list ${target}: ${found.error.message}`); // COPY-FLAG
  }
  const { provider } = found;
  if (!provider) {
    const names = discoveryProviders.map(({ id }) => id).join(' and ');
    const examples = discoveryProviders.map(({ id }) => `capy deploy ${id} --discover`).join(', ');
    return printRefusal(ERROR_CODES.DISCOVER_UNSUPPORTED_TARGET, `--discover is only available for the ${names} targets: ${examples}.`);
  }
  if (!provider.acceptsBaseUrl && flags.baseUrl !== undefined) {
    const supported = discoveryProviders.filter(p => p.acceptsBaseUrl).map(p => p.id).join(' or ');
    return printRefusal(ERROR_CODES.INVALID_FORMAT, `--base-url is only for the ${supported} target.`);
  }
  if (!provider.takesSavedKey && flags.key !== undefined) return printRefusal(ERROR_CODES.CONNECTOR_OPTION_NOT_APPLICABLE, `--key does not apply to ${provider.id}.`); // COPY-FLAG
  // Bare `capy` runs first, before anything is discovered, planned or written (docs/conflict-resolution.md). This run
  // writes no env: its only writes are `.capy/deploy.json` PRs into the discovered repos, through the GitHub API, so no
  // per-repo sync is needed beyond this one in the working directory. It never prompts, so a difference is reported
  // (exit 3, the payload alone on stdout) and answered by a rerun with `--resolve` + `--conflict`.
  conflictFlagsOrExit(conflictFlags, true);
  await gateFirst({ devMode, json: true, nonTty: true, conflictFlags, dryRun });
  return provider.run({ dryRun, plan: flags.plan, confirm: flags.confirm, baseUrl: flags.baseUrl, key: flags.key }, devMode);
}
