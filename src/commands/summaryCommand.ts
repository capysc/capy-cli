/**
 * `capy summary` (CAP-952, spec 3k §6.1): what this folder has hooked up, in two sections, Variables and Deployments.
 * The terminal gets the table; `--json` gets `summary` and `summary_display`, the same object `capy setup` ends with.
 * Names only, never a value; nothing is sent anywhere.
 */
import { ERROR_CODES } from '../types/index';
import { setupSummary, summaryLines, summaryMarkdown, type SetupSummary } from '../core/summary';
import type { Discovery } from '../core/discovery/scan';
import { realDeps, type LinkedFolder, type SetupDeps } from './setupCommand';
import { binName } from './binName';

export interface SummaryOptions {
  readonly json: boolean;
  readonly envPath?: string;
  readonly devMode?: boolean;
}

export type SummaryDeps = Pick<SetupDeps, 'linked' | 'discovery' | 'envNames'>;

export type SummaryOutcome =
  | { readonly kind: 'done'; readonly summary: SetupSummary }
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
  return { kind: 'done', summary };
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
    console.log(JSON.stringify({ ok: true, summary: outcome.summary, summary_display: summaryMarkdown(outcome.summary) }, null, 2));
    return;
  }
  const width = process.stdout.columns !== undefined && process.stdout.columns > 40 ? process.stdout.columns : 100;
  console.log(summaryLines(outcome.summary, width).join('\n'));
}
