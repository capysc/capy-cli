/** `--discover` once it's known what the provider has: plan, get a yes, run each folder and commit. It never prompts. Knows no provider. */
import { defaultDiscoveryCommitBranchName, snapshotPathStatus } from '../../git/discoveryCommit';
import type { GateOptions } from '../../sync/gate';
import { listOrgProjectsOrUnavailable } from '../capyCommand';
import { confirmFromTerminalMessage, needsHumanYes } from '../agentConfirm';
import { discoveryCodesFor } from './discoveryCodes';
import {
  applyCollisionResolutions, branchNameOf, findCandidateReposResult, orderEnvironments, planServices, resolveCollisions, runDiscoverySequences,
  type CountVariables, type DiscoveryContext, type DiscoveryOutcome, type DiscoveryPlan, type DiscoveryPlanEnv, type DiscoveryPlanFolder, type DiscoverySequenceDeps, type FoundService,
} from './discoveryPlan';
import {
  buildRealDiscoverySequenceDeps, commitForAppliedRepos, commitPreviewForFolders, computeSameRunNameCollisions, defaultAskDiscoveryProjectName, defaultAskExistingOrNewProject,
  discoveryCommitPathsFor, peekLocalKeepForFolder, tracksDiscoveryFolder,
} from './discoverySteps';
import type { ConnectOpts, ConnectorModule } from './registry';

/** The part of a refusal's code that comes after the provider's own. */
export const DiscoveryStop = { EnvironmentNotFound: 'ENVIRONMENT_NOT_FOUND', MappingCollision: 'MAPPING_COLLISION', ConfirmationRequired: 'CONFIRMATION_REQUIRED' } as const;

export type DiscoverySource = Readonly<{
  id: string;
  label: string;
  /** What the refusal codes start with. */
  prefix: string;
  services: readonly FoundService[];
  count: CountVariables;
  importOne: NonNullable<ConnectorModule['import']>;
  /** What the import of one environment needs to find it. */
  importOpts: (env: DiscoveryPlanEnv) => ConnectOpts;
  /** How a person would name that environment's place on the command line. */
  words: (env: DiscoveryPlanEnv) => string;
  /** The flags that name a place, for a person who has to pick one. */
  flags: readonly string[];
  /** The place that wins where several want the same branch. */
  preferred?: string;
  cwd: string;
  /** This command as typed, safe to print. */
  argv: readonly string[];
  syncFolder?: (dir: string, gate: GateOptions) => ReturnType<DiscoverySequenceDeps['syncFolder']>;
}>;

// COPY-FLAG: minimal neutral wording, here and below.
function stepsMessage({ id, label, words }: DiscoverySource, folders: readonly DiscoveryPlanFolder[], overwrite: boolean, only?: readonly string[]): string {
  const steps = folders.reduce((n, { environments }) => n + environments.length, 0);
  return [
    `Run ${steps} step(s) across ${folders.length} folder(s) from ${label}${overwrite ? ' (--overwrite)' : ''}${only ? ` (--environment ${only.join(',')})` : ''}?`,
    ...folders.flatMap(({ folder, projectName, serviceName, initialized, mergedServices = [], environments }) => [
      `  ${folder || '.'} (${projectName}/${serviceName})${initialized ? '' : ' — capy (init)'}`,
      ...mergedServices.map(merged => `    + ${merged.serviceName} → ${folder || '.'} (branch ${merged.environmentNames.join(', ')})`),
      ...orderEnvironments(environments).map(env => {
        const command = `capy connect ${id} ${words(env)}${overwrite || env.willAutoOverwrite ? ' --overwrite' : ''}`;
        return `    capy checkout ${env.branchExists === true ? '' : '-b '}${branchNameOf(env)} && ${command}  (${env.variableCount} var(s), ${env.skippedCount} skipped)${env.willAutoOverwrite && !overwrite ? ' [auto-overwrite]' : ''}`;
      }),
    ]),
  ].join('\n');
}

export async function runDiscovery(ctx: DiscoveryContext, opts: ConnectOpts, source: DiscoverySource): Promise<DiscoveryOutcome> {
  const { id, label, prefix, cwd } = source;
  const codes = discoveryCodesFor(prefix);
  const refuse = (stop: string, message: string) => ({ ok: false as const, code: `${prefix}_${stop}`, message });
  const names = opts.environment?.split(',').map(name => name.trim()).filter(name => name !== '') ?? [];
  const only = names.length > 0 ? names : undefined;

  const scan = findCandidateReposResult(cwd, codes);
  const peek = { peekLocalKeep: peekLocalKeepForFolder, listServerBranches: (projectId: string) => ctx.serviceClient.listBranches(projectId) };
  const plan: DiscoveryPlan = { ...await planServices(source.services, scan.repos, peek, source.count, only), unreadableRepos: scan.unreadable };
  const unknown = names.filter(name => !plan.allEnvironmentNames.includes(name));
  if (unknown.length > 0) return refuse(DiscoveryStop.EnvironmentNotFound, `No such environment(s): ${unknown.join(', ')}. Environments found: ${plan.allEnvironmentNames.join(', ') || '(none)'}.`);

  const branch = defaultDiscoveryCommitBranchName(new Date(), id);
  const subject = `chore(capy): import ${label} environments`;
  if (opts.dryRun) {
    const commits = commitPreviewForFolders(plan.folders, branch, codes, subject);
    return { ok: true, dryRun: true, plan, ...(commits.length > 0 && { commits }) };
  }

  const settled = await resolveCollisions(orderEnvironments(plan.collisions), { interactive: false, ...(source.preferred && { preferredServiceId: source.preferred }) });
  if (!settled.ok) return refuse(DiscoveryStop.MappingCollision, `Several ${label} services map to the same folder + branch. Pass ${source.flags.join(' or ')} to pick one.`);
  const folders = applyCollisionResolutions(plan.folders, settled.resolutions);
  if (folders.length === 0) return { ok: true, dryRun: false, plan, applied: [] };
  if (!opts.yes) {
    return { ...refuse(DiscoveryStop.ConfirmationRequired, needsHumanYes(`capy connect ${id} --discover`)),
      elicitation: confirmFromTerminalMessage(stepsMessage(source, folders, !!opts.overwrite, only), !!opts.devMode, { folders: folders.map(({ folder }) => folder || '.') }, source.argv) };
  }

  // Read before anything is written, so the commit can tell what this run changed.
  const tracked = folders.filter(tracksDiscoveryFolder);
  const before = new Map([...new Set(tracked.map(({ repoDir }) => repoDir))].map(repoDir =>
    [repoDir, snapshotPathStatus(repoDir, tracked.filter(folder => folder.repoDir === repoDir).flatMap(({ folder }) => discoveryCommitPathsFor(folder)))] as const));
  const applied = await runDiscoverySequences(folders, { overwrite: !!opts.overwrite }, buildRealDiscoverySequenceDeps(ctx, source.importOne, {
    noPush: !!opts.noPush, interactive: false, json: !!opts.json, yes: true, codes, importOptsFor: source.importOpts,
    // A folder that differs from Capy is reported, not asked about.
    gate: { devMode: opts.devMode, json: true, nonTty: true, conflictFlags: opts.conflictFlags },
    syncFolder: source.syncFolder ?? (await import('../../sync/gate')).syncFolder,
    askExistingOrNewProject: defaultAskExistingOrNewProject, askProjectName: defaultAskDiscoveryProjectName,
    // One look before the first folder: a project this run makes isn't one that was there.
    existingProjectsSnapshot: await listOrgProjectsOrUnavailable(ctx.serviceClient), sameRunNameCollisions: computeSameRunNameCollisions(folders),
  }));
  const commits = commitForAppliedRepos(applied, before, branch, codes, subject);
  return { ok: true, dryRun: false, plan, applied, ...(commits.length > 0 && { commits }) };
}
