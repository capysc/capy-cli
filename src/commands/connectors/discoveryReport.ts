import { keptReport, placeholdersReport } from '../../core/placeholder';
import type { ConnectorModule } from './registry';
import { discoveryExitCode } from './discoveryExit';

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

/** Reports what a discovery planned and did: names and counts only. `projectKey` is the JSON key that holds the provider's project name. */
export const discoveryReporter = (label: string, projectKey: string): NonNullable<ConnectorModule['reportDiscovery']> => (outcome, opts, provider) => {
  const projectOf = (row: Readonly<Record<string, unknown>>): unknown => row[projectKey];
  const planForOutput = {
    ...(outcome.plan.environmentFilter ? { environmentFilter: outcome.plan.environmentFilter } : {}),
    folders: outcome.plan.folders.map((f) => ({
      repoDir: f.repoDir,
      folder: f.folder || '.',
      [projectKey]: f.projectName,
      service: f.serviceName,
      initialized: f.initialized,
      ...(f.mergedServices
        ? { mergedServices: f.mergedServices.map((m) => ({ [projectKey]: m.projectName, service: m.serviceName, branches: m.environmentNames })) }
        : {}),
      environments: f.environments.map((e) => ({
        branch: e.environmentName,
        variableCount: e.variableCount,
        skippedCount: e.skippedCount,
        // Preview only (see `DiscoveryPlanEnv.branchExists`'s own doc) —
        // undefined for an uninitialized folder, where it isn't knowable
        // yet. The real run always re-checks for itself regardless.
        ...(e.branchExists !== undefined ? { branchExists: e.branchExists } : {}),
        willAutoOverwrite: e.willAutoOverwrite,
      })),
    })),
    collisions: outcome.plan.collisions.map((c) => ({
      folder: c.folder || '.',
      branch: c.environmentName,
      candidates: c.candidates.map((cand) => `${cand.projectName}/${cand.serviceName}`),
    })),
    unmatched: outcome.plan.unmatched.map((u) => ({
      [projectKey]: u.projectName,
      service: u.serviceName,
      reason: u.reason,
    })),
    // Repos git itself refused to read (e.g. "dubious ownership") — shown
    // PROMINENTLY: a repo here means every one of its services silently
    // would have come back `no_remote_match` before this defect fix.
    unreadableRepos: outcome.plan.unreadableRepos.map((r) => ({ repoDir: r.repoDir, code: r.code, message: r.message })),
  };
  const appliedForOutput = outcome.applied?.map((f) =>
    f.ok
      ? {
          repoDir: f.repoDir,
          folder: f.folder || '.',
          ok: true as const,
          projectCreated: f.projectCreated,
          activeBranch: f.activeBranch,
          environments: f.environments.map((e) => ({
            branch: e.environmentName,
            branchCreated: e.branchCreated,
            overwrote: e.overwrote,
            imported: e.outcome.imported.map((i) => i.varName),
            ...(e.outcome.replacedNames ? { replacedNames: e.outcome.replacedNames } : {}),
            ...(e.outcome.cleared ? { cleared: e.outcome.cleared } : {}),
            unchanged: e.outcome.unchanged,
            skipped: e.outcome.skipped,
            ...(e.outcome.placeholders ? { placeholders: placeholdersReport(e.outcome.placeholders) } : {}),
            ...(e.outcome.kept ? { kept: keptReport(e.outcome.kept) } : {}),
            warnings: e.outcome.warnings,
          })),
        }
      : {
          repoDir: f.repoDir,
          folder: f.folder || '.',
          ok: false as const,
          code: f.code,
          message: f.message,
          // Joining an existing project needed a branch and nobody could be asked: the project's branches, for the caller to show the human.
          ...(f.branches === undefined ? {} : { branches: f.branches }),
          // A folder that differs from Capy and could not be asked: its rows and id, answered by a rerun (fingerprints only).
          ...(f.conflict === undefined ? {} : { conflict_id: f.conflict.conflict_id, conflicts: f.conflict.conflicts }),
          environments: f.environments.map((e) => ({
            branch: e.environmentName,
            branchCreated: e.branchCreated,
            overwrote: e.overwrote,
            imported: e.outcome.imported.map((i) => i.varName),
            ...(e.outcome.replacedNames ? { replacedNames: e.outcome.replacedNames } : {}),
            ...(e.outcome.cleared ? { cleared: e.outcome.cleared } : {}),
            unchanged: e.outcome.unchanged,
            skipped: e.outcome.skipped,
            ...(e.outcome.placeholders ? { placeholders: placeholdersReport(e.outcome.placeholders) } : {}),
            ...(e.outcome.kept ? { kept: keptReport(e.outcome.kept) } : {}),
            warnings: e.outcome.warnings,
          })),
        },
  );
  const commitsForOutput = outcome.commits?.map((c) =>
    c.ok
      ? c.dryRun
        ? { repoDir: c.repoDir, ok: true as const, dryRun: true as const, branch: c.branch, wouldCommitFiles: c.wouldCommitFiles }
        : { repoDir: c.repoDir, ok: true as const, dryRun: false as const, branch: c.branch, sha: c.sha, committedFiles: c.committedFiles }
      : { repoDir: c.repoDir, ok: false as const, code: c.code, message: c.message },
  );
  const linked =
    !!outcome.applied &&
    outcome.applied.some((f) =>
      f.environments.some((e) => e.outcome.imported.length > 0 || (e.outcome.cleared?.length ?? 0) > 0 || (e.outcome.placeholders?.length ?? 0) > 0),
    );
  // A per-folder failure still lets the OTHER folders' steps run (see
  // `runDiscoverySequences`) — but the run as a whole did not fully
  // succeed, so CI watching the exit code still sees it.
  const failedExit = discoveryExitCode(outcome.applied);
  const result = { linked, ...(failedExit === undefined ? {} : { exitCode: failedExit }) };

  if (opts.json) {
    console.log(
      JSON.stringify({
        ok: true,
        provider,
        dryRun: outcome.dryRun,
        cancelled: !!outcome.cancelled,
        ...(outcome.saved === undefined ? {} : { saved: outcome.saved }),
        ...(outcome.notices === undefined ? {} : { notices: outcome.notices }),
        plan: planForOutput,
        ...(appliedForOutput ? { applied: appliedForOutput } : {}),
        ...(commitsForOutput ? { commits: commitsForOutput } : {}),
      }),
    );
    return result;
  }

  console.log('');
  const filterNote = planForOutput.environmentFilter ? ` (--environment ${planForOutput.environmentFilter.join(',')})` : '';
  console.log(outcome.dryRun ? `  Dry run — nothing written.${filterNote}` : `  Discovery plan:${filterNote}`);
  if (planForOutput.unreadableRepos.length > 0) {
    // Shown BEFORE the folders — a repo git itself refused to read means
    // every one of its services would otherwise silently look unmatched.
    console.log('  ⚠ Repos git could not read:');
    for (const r of planForOutput.unreadableRepos) {
      console.log(`    ${r.repoDir} (${r.code}): ${r.message}`);
    }
  }
  if (planForOutput.folders.length === 0) {
    console.log(`  No matching ${label} services found.`);
  }
  for (const f of planForOutput.folders) {
    console.log(`  ${B(f.folder)}  (${projectOf(f)} / ${f.service})${f.initialized ? '' : ' — capy (init)'}`);
    for (const m of f.mergedServices ?? []) {
      console.log(`    + ${projectOf(m)} / ${m.service} → ${f.folder} (branch ${m.branches.join(', ')})`);
    }
    for (const e of f.environments) {
      const checkoutCmd = e.branchExists === true ? `checkout ${e.branch}` : `checkout -b ${e.branch}`;
      console.log(
        `    ${checkoutCmd}: ${e.variableCount} var(s), ${e.skippedCount} skipped${e.willAutoOverwrite ? ' [auto-overwrite]' : ''}`,
      );
    }
  }
  if (planForOutput.collisions.length > 0) {
    console.log('  Collisions:');
    for (const c of planForOutput.collisions) {
      console.log(`    ${c.folder} / ${c.branch}: ${c.candidates.join(', ')}`);
    }
  }
  if (planForOutput.unmatched.length > 0) {
    console.log('  Unmatched:');
    for (const u of planForOutput.unmatched) {
      console.log(`    ${projectOf(u)} / ${u.service} (${u.reason})`);
    }
  }
  if (outcome.cancelled) {
    console.log('  Cancelled — nothing written.');
  } else if (appliedForOutput) {
    for (const f of appliedForOutput) {
      console.log(`  ${B(f.folder)}${f.ok && f.projectCreated ? ' (new project)' : ''}`);
      for (const e of f.environments) {
        const clearedCount = e.cleared?.length ?? 0;
        console.log(
          `    ${e.branch}${e.branchCreated ? ' (new branch)' : ''}${e.overwrote ? ' (--overwrite)' : ''}: ` +
            `imported ${e.imported.length}, unchanged ${e.unchanged.length}, skipped ${e.skipped.length}` +
            (clearedCount > 0 ? `, cleared ${clearedCount}` : ''),
        );
        for (const w of e.warnings) {
          console.log(`      ⚠ ${w.code}: ${w.names.join(', ')}`);
        }
      }
      if (!f.ok) {
        console.log(`    ✗ ${f.code}: ${f.message}`);
      } else if (f.activeBranch) {
        // Names only — which branch the folder's LOCAL .env/.capy/branch
        // ended on (Vince: "folder is on branch X").
        console.log(`    folder is on branch ${f.activeBranch}`);
      }
    }
  }
  if (commitsForOutput && commitsForOutput.length > 0) {
    console.log('  Commit:');
    for (const c of commitsForOutput) {
      if (!c.ok) {
        console.log(`    ${c.repoDir}: ✗ ${c.code}: ${c.message}`);
      } else if (c.dryRun) {
        console.log(`    ${c.repoDir}: would commit ${c.wouldCommitFiles.length} file(s) onto ${c.branch}`);
      } else {
        console.log(`    ${c.repoDir}: committed ${c.committedFiles.length} file(s) onto ${c.branch} (${c.sha.slice(0, 8)})`);
      }
    }
  }
  console.log('');
  return result;
};
