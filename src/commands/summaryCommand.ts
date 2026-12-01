/**
 * `capy summary` (CAP-952, spec 3k §6.1): what this folder has hooked up, in two sections, Detected services and Deployments.
 * The terminal gets the table; `--json` gets `summary`, `summary_path` and `summary_display`, the same as `capy setup` ends with.
 * Both write the full summary file, `.capy/summary.md`. Names only, never a value; nothing is sent anywhere.
 */
import { ERROR_CODES } from '../types/index';
import { setupSummary, summaryLines, summaryMarkdown, SUMMARY_COPY, type SetupSummary } from '../core/summary';
import { readFileSync } from 'fs';
import { targetFor, type Discovery, type DiscoveredTarget } from '../core/discovery/scan';
import { DISCOVERY_COPY, discoverStep, foundInfrastructure, parseFindings, type DeploymentTarget, type Findings, type FindingsIgnored } from '../core/discovery/findings';
import { readFindingsFile, writeFindingsFile } from '../core/discoveryFile';
import { realDeps, summaryFileOrNone, type LinkedFolder, type SetupDeps } from './setupCommand';
import { binName } from './binName';

export interface SummaryOptions {
  readonly json: boolean;
  readonly envPath?: string;
  readonly devMode?: boolean;
  /**
   * CAP-971: the agent's discovery, as a file path, `-` for stdin, or the JSON itself. Kept in `.capy/discovery.json`;
   * without it, the findings kept last are used.
   */
  readonly findings?: string;
}

export interface FindingsDeps {
  /** The text `--findings` names: the file, stdin for `-`, or the value itself when it is JSON. */
  readonly readFindingsInput: (source: string) => string;
  readonly readFindings: (names: readonly string[]) => Findings | undefined;
  readonly writeFindings: (findings: Findings) => string | null;
  /** A deployment target the agent found that the scan didn't. */
  readonly target: (target: DeploymentTarget) => DiscoveredTarget;
}

export type SummaryDeps = Pick<SetupDeps, 'linked' | 'discovery' | 'envNames' | 'writeSummary'> & Partial<FindingsDeps>;

export type SummaryOutcome =
  | { readonly kind: 'done'; readonly summary: SetupSummary; readonly path: string | null; readonly ignored?: FindingsIgnored; readonly discover?: Readonly<Record<string, unknown>> }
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
  let findings: Findings | undefined;
  let ignored: FindingsIgnored | undefined;
  if (options.findings !== undefined) {
    let parsed;
    try {
      parsed = parseFindings(JSON.parse(deps.readFindingsInput?.(options.findings) ?? '') as unknown, names);
    } catch {
      return { kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, message: DISCOVERY_COPY.unreadable, next_command: DISCOVERY_COPY.command(binName(options.devMode === true)) };
    }
    if (!parsed.ok) return { kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, message: parsed.message, next_command: DISCOVERY_COPY.command(binName(options.devMode === true)) };
    findings = parsed.findings;
    ignored = parsed.ignored;
    try {
      deps.writeFindings?.(findings);
    } catch {
      // Kept for later summaries only: the summary below still shows them.
    }
  } else {
    try {
      findings = deps.readFindings?.(names);
    } catch {
      findings = undefined;
    }
  }
  let scan: Discovery | undefined;
  try {
    scan = deps.discovery();
  } catch {
    scan = undefined;
  }
  let infrastructure: Discovery['infrastructure'] = scan?.infrastructure ?? [];
  if (findings !== undefined && deps.target !== undefined) infrastructure = foundInfrastructure(findings, infrastructure, deps.target);
  const summary = setupSummary({ project: folder.projectName ?? null, org: null, branch: folder.activeBranch, names, discovery: { infrastructure }, ...(findings !== undefined ? { findings } : {}) });
  // Without findings, the agent gets the same discovery step setup hands it (CAP-971), so "Run discovery again" works.
  const discover = options.findings === undefined && scan !== undefined ? discoverStep(scan, names, binName(options.devMode === true)) : undefined;
  return { kind: 'done', summary, path: summaryFileOrNone(deps, summary), ...(ignored !== undefined ? { ignored } : {}), ...(discover !== undefined ? { discover } : {}) };
}

/** Reads `--findings`: stdin for `-`, the value itself when it starts with `{`, else the file it names. */
export function readFindingsInput(source: string): string {
  if (source === '-') return readFileSync(0, 'utf-8');
  if (source.trimStart().startsWith('{')) return source;
  return readFileSync(source, 'utf-8');
}

function realSummaryDeps(options: SummaryOptions): SummaryDeps {
  const bin = binName(options.devMode === true);
  return {
    ...realDeps({ answers: {}, envPath: options.envPath, devMode: options.devMode }),
    readFindingsInput,
    readFindings: (names) => readFindingsFile(process.cwd(), names),
    writeFindings: (findings) => writeFindingsFile(process.cwd(), findings),
    target: (target) => targetFor(target, { envIsSet: (name) => (process.env[name] ?? '') !== '', bin }),
  };
}

export async function summaryCommand(options: SummaryOptions, deps: SummaryDeps = realSummaryDeps(options)): Promise<void> {
  const outcome = await summaryOutcome(options, deps);
  if (outcome.kind === 'refusal') {
    if (options.json) console.log(JSON.stringify({ ok: false, code: outcome.code, message: outcome.message, next_command: outcome.next_command }, null, 2));
    else console.error(outcome.message);
    process.exitCode = 1;
    return;
  }
  if (options.json) {
    console.log(JSON.stringify({ ok: true, summary: outcome.summary, summary_path: outcome.path, summary_display: summaryMarkdown(outcome.summary, outcome.path), ...(outcome.ignored !== undefined ? { ignored: outcome.ignored } : {}), ...(outcome.discover !== undefined ? { discover: outcome.discover } : {}) }, null, 2));
    return;
  }
  console.log(summaryLines(outcome.summary).join('\n'));
  if (outcome.path !== null) console.log(`\n${SUMMARY_COPY.fullSummaryAt(outcome.path)}`);
}
