/**
 * `capy summary` (CAP-952, spec 3k §6.1): what this folder has hooked up, in two sections, Detected services and Detected Deployment Targets.
 * The terminal gets the table; `--json` gets `summary`, `summary_path` and `summary_display`, the same as `capy setup` ends with.
 * Both write the full summary file, `.capy/summary.md`. Names only, never a value; nothing is sent anywhere.
 */
import { ERROR_CODES } from '../types/index';
import { setupSummary, summaryLines, summaryMarkdown, SUMMARY_COPY, type SetupSummary } from '../core/summary';
import { readFileSync, statSync } from 'fs';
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
  /**
   * CAP-971 (conversation setup, CAP-957): ends the open Keep conversation waiting on this discovery with the summary.
   * Its id, or null when none is waiting.
   */
  readonly endConversation: (ended: Readonly<Record<string, unknown>>) => Promise<string | null>;
}

export type SummaryDeps = Pick<SetupDeps, 'linked' | 'discovery' | 'envNames' | 'writeSummary'> & Partial<FindingsDeps>;

export type SummaryOutcome =
  | {
    readonly kind: 'done';
    readonly summary: SetupSummary;
    readonly path: string | null;
    /** CAP-971: no findings are kept yet, so the summary has every name under Other and the agent gets `discover`. */
    readonly discover?: Readonly<Record<string, unknown>>;
    /** False when no findings are kept yet: the summary is every name under Other. */
    readonly kept?: boolean;
    /** After `--findings`: what was left out, and where the findings were kept (null when they couldn't be). */
    readonly ignored?: FindingsIgnored;
    readonly findingsPath?: string | null;
    /** The Keep conversation the summary ended, when one was waiting on this discovery. */
    readonly conversation?: string;
  }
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
  const bin = binName(options.devMode === true);
  const again = DISCOVERY_COPY.command(bin);
  let findings: Findings | undefined;
  let ignored: FindingsIgnored | undefined;
  let findingsPath: string | null | undefined;
  if (options.findings !== undefined) {
    let text: string;
    try {
      text = deps.readFindingsInput?.(options.findings) ?? '';
    } catch (error) {
      return { kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, message: error instanceof FindingsInputError ? error.message : DISCOVERY_COPY.unreadable, next_command: again };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, message: DISCOVERY_COPY.unreadable, next_command: again };
    }
    const parsed = parseFindings(raw, names);
    if (!parsed.ok) return { kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, message: parsed.message, next_command: again };
    findings = parsed.findings;
    ignored = parsed.ignored;
    try {
      findingsPath = deps.writeFindings?.(findings) ?? null;
    } catch {
      findingsPath = null;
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
  // CAP-971: the summary is the agent's findings, never the fixed scan. With none kept yet, every name is under Other
  // and no deployment is shown, and the agent is handed the discovery step with the scan as its suggestions.
  const infrastructure = findings !== undefined && deps.target !== undefined ? foundInfrastructure(findings, scan?.infrastructure ?? [], deps.target) : [];
  const summary = setupSummary({ project: folder.projectName ?? null, org: null, branch: folder.activeBranch, names, discovery: { infrastructure }, ...(findings !== undefined ? { findings } : { groupServices: false }) });
  // Without `--findings`, the discovery step is handed back so the agent can run discovery (again). With no findings
  // kept yet, an agent gets only that step: a summary of every name under Other is no answer.
  const discover = options.findings === undefined && scan !== undefined ? discoverStep(scan, names, again) : undefined;
  if (findings === undefined && discover !== undefined && options.json) return { kind: 'done', summary, path: null, discover, kept: false };
  let conversation: string | null = null;
  if (options.findings !== undefined && deps.endConversation !== undefined) {
    try {
      conversation = await deps.endConversation({ org: { id: folder.organizationId ?? null }, project: { id: folder.projectId, name: folder.projectName ?? null }, branch: { name: folder.activeBranch }, summary });
    } catch {
      conversation = null;
    }
  }
  return { kind: 'done', summary, path: summaryFileOrNone(deps, summary), kept: findings !== undefined, ...(conversation !== null ? { conversation } : {}), ...(discover !== undefined ? { discover } : {}), ...(ignored !== undefined ? { ignored, findingsPath: findingsPath ?? null } : {}) };
}

/** A `--findings` source that can't be read, with what to do instead. */
export class FindingsInputError extends Error {}

/** The most `--findings` reads. */
const MAX_FINDINGS_BYTES = 1024 * 1024;

/** Reads `--findings`: stdin for `-`, the value itself when it starts with `{`, else the regular file it names. */
export function readFindingsInput(source: string): string {
  if (source === '-') {
    if (process.stdin.isTTY === true) throw new FindingsInputError(DISCOVERY_COPY.noStdin);
    const text = readFileSync(0, 'utf-8');
    if (Buffer.byteLength(text, 'utf8') > MAX_FINDINGS_BYTES) throw new FindingsInputError(DISCOVERY_COPY.tooBig);
    return text;
  }
  if (source.trimStart().startsWith('{')) return source;
  const stat = statSync(source);
  if (!stat.isFile() || stat.size > MAX_FINDINGS_BYTES) throw new FindingsInputError(DISCOVERY_COPY.tooBig);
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
    endConversation: async (ended) => {
      const { endWithSummary, realConversationDeps } = await import('./setupConversation');
      const conversation = await realConversationDeps({ devMode: options.devMode === true, setup: async () => { throw new Error('no setup here'); } });
      return endWithSummary(conversation, ended);
    },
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
    const body = outcome.kept === false
      ? { ok: true, discover: outcome.discover }
      : {
        ok: true, summary: outcome.summary, summary_path: outcome.path, summary_display: summaryMarkdown(outcome.summary, outcome.path),
        ...(outcome.ignored !== undefined ? { ignored: outcome.ignored, findings_path: outcome.findingsPath ?? null, ...(outcome.findingsPath === null ? { warning: DISCOVERY_COPY.notKept } : {}) } : {}),
        ...(outcome.discover !== undefined ? { discover: outcome.discover } : {}),
        ...(outcome.conversation !== undefined ? { conversation: { flow_id: outcome.conversation, state: 'done' } } : {}),
      };
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  console.log(summaryLines(outcome.summary).join('\n'));
  if (outcome.path !== null) console.log(`\n${SUMMARY_COPY.fullSummaryAt(outcome.path)}`);
  if (outcome.kept === false) console.log(`\n${DISCOVERY_COPY.none}\n\n${SUMMARY_COPY.rediscoverPrompt(binName(options.devMode === true))}`);
  if (outcome.findingsPath === null) console.log(`\n${DISCOVERY_COPY.notKept}`);
}
