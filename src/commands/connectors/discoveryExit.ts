import { EXIT_NEEDS_INPUT } from '../../ui/interactive';

/**
 * The exit code of a discovery run from its per-folder results: `undefined` when every folder was applied; `EXIT_NEEDS_INPUT`
 * when a folder differed from Capy and nobody could answer (its rows and `conflict_id` are in the report, nothing was
 * written into it), and likewise when joining an existing project needed a branch nobody could be asked for (the project's
 * `branches` are in the report); 1 for any other per-folder failure. The OTHER folders' steps still ran.
 */
export function discoveryExitCode(
  applied: ReadonlyArray<{ readonly ok: boolean; readonly conflict?: unknown; readonly branches?: unknown }> | undefined,
): number | undefined {
  const failed = (applied ?? []).filter((f) => !f.ok);
  if (failed.length === 0) return undefined;
  return failed.some((f) => f.conflict !== undefined || f.branches !== undefined) ? EXIT_NEEDS_INPUT : 1;
}
