/** Reads what a Dokploy server has, for `--discover`. Everything after that is the same for every provider: see `discoveryPlan.ts`. */
import { posix } from 'node:path';
import { type DokployClient, type DokployProjectSummary, listImportableEntries } from '../../deploy/dokployApi';
import { DOKPLOY_DISCOVERY_CODES, type DiscoveryCodes } from './discoveryCodes';
import { type CandidateRepo, type CandidateReposResult, type DiscoveryPlan, type ListServerBranches, type PeekLocalKeep,
  findCandidateReposResult as findRepos, normalizeRelativeDir, planServices } from './discoveryPlan';
export * from './discoveryPlan';

export type DiscoveryServiceKind = 'application' | 'compose';

export function findCandidateReposResult(cwd: string, codes: Pick<DiscoveryCodes, 'remoteUnreadable'> = DOKPLOY_DISCOVERY_CODES): CandidateReposResult {
  return findRepos(cwd, codes);
}

/** Every candidate repo dir under `cwd` that has a parseable `origin` remote. Kept for callers that don't need the unreadable-repo distinction — `findCandidateReposResult` is what `buildDiscoveryPlan`'s caller actually uses. */
export function findCandidateRepos(cwd: string): readonly CandidateRepo[] {
  return findCandidateReposResult(cwd).repos;
}

/** A Compose service's folder is its compose file's directory; an Application's is the repo root (`''`). */
export function serviceFolder(service: { serviceKind: DiscoveryServiceKind; composePath?: string }): string {
  if (service.serviceKind === 'application' || !service.composePath) return '';
  return normalizeRelativeDir(posix.dirname(normalizeRelativeDir(service.composePath)));
}

export interface ServiceDetail {
  /** Dokploy PROJECT id (CAP-703); `projectName` alone is not unique. */
  projectId?: string;
  projectName: string;
  environmentId: string;
  environmentName: string;
  serviceId: string;
  serviceKind: DiscoveryServiceKind;
  serviceName: string;
  sourceType?: string;
  owner?: string;
  repository?: string;
  branch?: string;
  composePath?: string;
  /** Application only (CAP-703): the build directory within the repo. UNVERIFIED live — see `DokployApplication.buildPath`. */
  buildPath?: string;
  rawEnv: string | null;
}

/** `listProjects`/`getApplication`/`getCompose` only — the read-only surface discovery needs from a `DokployClient`. */
export type DiscoveryDokployClient = Pick<DokployClient, 'listProjects' | 'getApplication' | 'getCompose'>;

function serviceDisplayName(ref: { name?: string; appName?: string; id: string }): string {
  return ref.name ?? ref.appName ?? ref.id;
}

/** Every service across every project/environment, with full detail (`GET application.one`/`GET compose.one` each). Sequential — deterministic call order for tests, and gentle on the Dokploy instance. */
interface ServiceRefContext {
  projectId: string;
  projectName: string;
  environmentId: string;
  environmentName: string;
  serviceId: string;
  serviceKind: DiscoveryServiceKind;
  serviceName: string;
}

/** Every (project, environment, service-ref) triple, flattened — the fetch loop below reduces over this list rather than nesting three loops with a mutable accumulator. */
function flattenServiceRefs(projects: readonly DokployProjectSummary[]): readonly ServiceRefContext[] {
  return projects.flatMap((project) =>
    project.environments.flatMap((env) => [
      ...env.applications.map((ref) => ({
        projectId: project.projectId,
        projectName: project.name,
        environmentId: env.environmentId,
        environmentName: env.name,
        serviceId: ref.id,
        serviceKind: 'application' as const,
        serviceName: serviceDisplayName(ref),
      })),
      ...env.composes.map((ref) => ({
        projectId: project.projectId,
        projectName: project.name,
        environmentId: env.environmentId,
        environmentName: env.name,
        serviceId: ref.id,
        serviceKind: 'compose' as const,
        serviceName: serviceDisplayName(ref),
      })),
    ]),
  );
}

/**
 * Every service with its full detail. `onProgress` (CAP-703) is told after
 * each service has been read, so a caller can report progress somewhere that
 * is not stdout.
 */
export async function fetchAllServiceDetails(
  client: DiscoveryDokployClient,
  onProgress?: (done: number, total: number) => void,
  /** Only these service ids are read in full (a plan names a few of them); the rest are skipped without a request. */
  only?: ReadonlySet<string>,
): Promise<readonly ServiceDetail[]> {
  const projects = await client.listProjects();
  const refs = flattenServiceRefs(projects).filter((ref) => only === undefined || only.has(ref.serviceId));
  // Sequential (not parallel): deterministic call order for tests, and
  // gentle on the Dokploy instance. A `.reduce` over a promise keeps that
  // order without a mutable accumulator — same pattern the single-service
  // import's own conflict-classification reduce uses.
  return refs.reduce<Promise<readonly ServiceDetail[]>>(async (accPromise, ref) => {
    const acc = await accPromise;
    const detail = await fetchOneServiceDetail(client, ref);
    onProgress?.(acc.length + 1, refs.length);
    return [...acc, detail];
  }, Promise.resolve([]));
}

async function fetchOneServiceDetail(client: DiscoveryDokployClient, ref: ServiceRefContext): Promise<ServiceDetail> {
  if (ref.serviceKind === 'application') {
    const app = await client.getApplication(ref.serviceId);
    return {
      ...ref,
      sourceType: app.sourceType,
      owner: app.owner,
      repository: app.repository,
      branch: app.branch,
      buildPath: app.buildPath,
      rawEnv: app.env,
    };
  }
  const compose = await client.getCompose(ref.serviceId);
  return {
    ...ref,
    sourceType: compose.sourceType,
    owner: compose.owner,
    repository: compose.repository,
    branch: compose.branch,
    composePath: compose.composePath,
    rawEnv: compose.env,
  };
}

/** The one rule for "this service tracks a git repo": an owner and a repository, and not a `raw` source. Shared by `capy connect dokploy --discover` and `capy deploy dokploy --discover`. */
export function hasGitSource(detail: Pick<ServiceDetail, 'owner' | 'repository' | 'sourceType'>): boolean {
  return !!detail.owner && !!detail.repository && detail.sourceType?.toLowerCase() !== 'raw';
}

/** Reads every service, then plans. */
export async function buildDiscoveryPlan(
  client: DiscoveryDokployClient,
  repos: readonly CandidateRepo[],
  peek: { peekLocalKeep: PeekLocalKeep; listServerBranches: ListServerBranches },
  environmentFilter?: readonly string[],
): Promise<DiscoveryPlan> {
  const details = await fetchAllServiceDetails(client);
  const services = details.map((detail) => ({
    projectName: detail.projectName, environmentName: detail.environmentName, serviceId: detail.serviceId, serviceKind: detail.serviceKind,
    serviceName: detail.serviceName, branch: detail.branch, folder: serviceFolder(detail),
    ...(hasGitSource(detail) && { owner: detail.owner, repository: detail.repository }),
  }));
  return planServices(services, repos, peek, async ({ serviceId }) => {
    const entries = listImportableEntries(details.find((detail) => detail.serviceId === serviceId)!.rawEnv);
    const variableCount = entries.filter((entry) => !entry.skip).length;
    return { variableCount, skippedCount: entries.length - variableCount };
  }, environmentFilter);
}
