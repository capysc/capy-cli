/**
 * `capy summary` (CAP-952, spec 3k §6.1): what this folder has hooked up, in two sections, Detected services and Detected Deployment Targets.
 * The terminal gets the table; `--json` gets `summary`, `summary_path` and `summary_display`, the same as `capy setup` ends with.
 * Both write the full summary file, `.capy/summary.md`. Names only, never a value; nothing is sent anywhere.
 */
import { ERROR_CODES } from '../types/index';
import { setupSummary, summaryLines, summaryMarkdown, SUMMARY_COPY, type SetupSummary } from '../core/summary';
import type { Discovery } from '../core/discovery/scan';
import { realDeps, recordServicesOrNone, summaryFileOrNone, type LinkedFolder, type SetupDeps } from './setupCommand';
import { binName } from './binName';

export interface SummaryOptions {
  readonly json: boolean;
  readonly envPath?: string;
  readonly devMode?: boolean;
}

export type SummaryDeps = Pick<SetupDeps, 'linked' | 'discovery' | 'envNames' | 'writeSummary' | 'recordServices'>;

export type SummaryOutcome =
  | { readonly kind: 'done'; readonly summary: SetupSummary; readonly path: string | null }
  | { readonly kind: 'refusal'; readonly code: string; readonly message: string; readonly next_command: string };

export async function summaryOutcome(options: SummaryOptions, deps: SummaryDeps): Promise<SummaryOutcome> {
  let folder: LinkedFolder;
  try {
    folder = await deps.linked();
  } catch {
    folder = { activeBranch: null };
  }
  if (folder.projectId === undefined) {
    const next = `${binName(options.devMode === true)} setup --json`;
    return { kind: 'refusal', code: ERROR_CODES.NO_KEEP_FILE, message: `This folder is not set up with Capy yet. Run \`${next}\` to set it up.`, next_command: next }; // COPY-FLAG
  }
  let names: readonly string[] = [];
  try {
    names = deps.envNames?.() ?? [];
  } catch {
    names = [];
  }
  let infrastructure: Discovery['infrastructure'] = [];
  try {
    infrastructure = deps.discovery().infrastructure;
  } catch {
    infrastructure = [];
  }
  const summary = setupSummary({ project: folder.projectName ?? null, org: null, branch: folder.activeBranch, names, discovery: { infrastructure } });
  const path = summaryFileOrNone(deps, summary);
  await recordServicesOrNone(deps, summary);
  return { kind: 'done', summary, path };
}

export async function summaryCommand(options: SummaryOptions, deps: SummaryDeps = realDeps({ answers: {}, envPath: options.envPath, devMode: options.devMode })): Promise<void> {
  const outcome = await summaryOutcome(options, deps);
  if (outcome.kind === 'refusal') {
    if (options.json) console.log(JSON.stringify({ ok: false, code: outcome.code, message: outcome.message, next_command: outcome.next_command }, null, 2));
    else console.error(outcome.message);
    process.exitCode = 1;
    return;
  }
  if (options.json) {
    console.log(JSON.stringify({ ok: true, summary: outcome.summary, summary_path: outcome.path, summary_display: summaryMarkdown(outcome.summary, outcome.path) }, null, 2));
    return;
  }
  console.log(summaryLines(outcome.summary).join('\n'));
  if (outcome.path !== null) console.log(`\n${SUMMARY_COPY.fullSummaryAt(outcome.path)}`);
}
