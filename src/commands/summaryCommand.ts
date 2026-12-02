/**
 * `capy summary` (CAP-952, spec 3k §6.1): what this folder has hooked up, in two sections, Detected services and Detected Deployment Targets.
 * The terminal gets the table; `--json` gets `summary` and `summary_display`, the same as `capy setup` ends with. No
 * file is written: the Keep conversation keeps the summary. Names only, never a value.
 */
import { ERROR_CODES } from '../types/index';
import { recordedSummary, servicesFromFindings, summaryLines, summaryMarkdown, SUMMARY_COPY, type SetupSummary } from '../core/summary';
import { readFileSync, statSync } from 'fs';
import type { Discovery } from '../core/discovery/scan';
import { DISCOVERY_COPY, discoverStep, parseFindings, type Findings, type FindingsIgnored } from '../core/discovery/findings';
import { writeFindingsFile } from '../core/discoveryFile';
import { platformOf, realDeps, recordedOrNone, recordServicesOrNone, type LinkedFolder, type SetupDeps } from './setupCommand';
import { binName } from './binName';

export interface SummaryOptions {
  readonly json: boolean;
  readonly envPath?: string;
  readonly devMode?: boolean;
  /**
   * CAP-971: the agent's discovery, as a file path, `-` for stdin, or the JSON itself. The services it names are
   * recorded in keep.lock, which the summary is built from; the findings themselves are kept in `.capy/discovery.json`.
   */
  readonly findings?: string;
}

export interface FindingsDeps {
  /** The text `--findings` names: the file, stdin for `-`, or the value itself when it is JSON. */
  readonly readFindingsInput: (source: string) => string;
  readonly writeFindings: (findings: Findings) => string | null;
  /**
   * CAP-971 (conversation setup, CAP-957): ends the open Keep conversation waiting on this discovery with the summary.
   * Its id, or null when none is waiting.
   */
  readonly endConversation: (ended: Readonly<Record<string, unknown>>) => Promise<string | null>;
}

export type SummaryDeps = Pick<SetupDeps, 'linked' | 'discovery' | 'envNames' | 'recordServices' | 'recorded' | 'platform'> & Partial<FindingsDeps>;

export type SummaryOutcome =
  | {
    readonly kind: 'done';
    readonly summary: SetupSummary;
    /** CAP-971: the discovery step, so the agent can record (or record again) the folder's services. */
    readonly discover?: Readonly<Record<string, unknown>>;
    /** False when keep.lock records no services yet: the summary is every name under Other. */
    readonly kept?: boolean;
    /** After `--findings`: what was left out, and where the findings were kept (null when they couldn't be). */
    readonly ignored?: FindingsIgnored;
    readonly findingsPath?: string | null;
    /** The Keep conversation the summary ended, when one was waiting on this discovery. */
    readonly conversation?: string;
  }
  | { readonly kind: 'refusal'; readonly code: string; readonly message: string; readonly next_command: string };

type SummaryRefusal = Extract<SummaryOutcome, { kind: 'refusal' }>;

/** The `--findings` given (refused when unusable), or none when the run has no `--findings`. */
type FindingsRead =
  | { readonly ok: true; readonly findings: Findings | undefined; readonly ignored?: FindingsIgnored; readonly findingsPath?: string | null }
  | { readonly ok: false; readonly refusal: SummaryRefusal };

export async function summaryOutcome(options: SummaryOptions, deps: SummaryDeps): Promise<SummaryOutcome> {
  const folder = await linkedOrNone(deps);
  if (folder.projectId === undefined) {
    const next = `${binName(options.devMode === true)} setup --json`;
    return { kind: 'refusal', code: ERROR_CODES.NO_KEEP_FILE, message: `This folder is not set up with Capy yet. Run \`${next}\` to set it up.`, next_command: next }; // COPY-FLAG
  }
  const names = envNamesOrNone(deps);
  const bin = binName(options.devMode === true);
  const again = DISCOVERY_COPY.command(bin);
  const read = options.findings !== undefined ? givenFindings(options.findings, names, again, deps) : { ok: true as const, findings: undefined };
  if (read.ok === false) return read.refusal;
  const { findings, ignored, findingsPath } = read;
  // The summary is the recorded state, never a scan or a guess. The agent's findings name the services, which are
  // recorded in keep.lock first and shown as recorded; without findings, keep.lock's services are read as they are.
  const recorded = recordedOrNone(deps);
  const services = findings !== undefined ? servicesFromFindings(findings) : recorded.services;
  if (findings !== undefined) await recordServicesOrNone(deps, services ?? []);
  const summary = recordedSummary({ project: folder.projectName ?? null, org: null, branch: folder.activeBranch, names, services, targets: recorded.targets, platform: platformOf(deps) });
  // Without `--findings`, the discovery step is handed back so the agent can record (or record again) the services.
  // With none recorded yet, an agent gets only that step: a summary of every name under Other is no answer.
  const scan = scanOrNone(deps);
  const discover = options.findings === undefined && scan !== undefined ? discoverStep(scan, names, again) : undefined;
  if (services === undefined && discover !== undefined && options.json) return { kind: 'done', summary, discover, kept: false };
  const conversation = options.findings !== undefined ? await endedConversation(deps, folder, summary) : null;
  return { kind: 'done', summary, kept: services !== undefined, ...(conversation !== null ? { conversation } : {}), ...(discover !== undefined ? { discover } : {}), ...(ignored !== undefined ? { ignored, findingsPath: findingsPath ?? null } : {}) };
}

async function linkedOrNone(deps: Pick<SummaryDeps, 'linked'>): Promise<LinkedFolder> {
  try {
    return await deps.linked();
  } catch {
    return { activeBranch: null };
  }
}

function envNamesOrNone(deps: Pick<SummaryDeps, 'envNames'>): readonly string[] {
  try {
    return deps.envNames?.() ?? [];
  } catch {
    return [];
  }
}

function scanOrNone(deps: Pick<SummaryDeps, 'discovery'>): Discovery | undefined {
  try {
    return deps.discovery();
  } catch {
    return undefined;
  }
}

function findingsRefusal(message: string, again: string): FindingsRead {
  return { ok: false, refusal: { kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, message, next_command: again } };
}

/** The `--findings` text, or the message that says why it can't be read. */
function findingsText(source: string, deps: Pick<SummaryDeps, 'readFindingsInput'>): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } {
  try {
    return { ok: true, text: deps.readFindingsInput?.(source) ?? '' };
  } catch (error) {
    return { ok: false, message: error instanceof FindingsInputError ? error.message : DISCOVERY_COPY.unreadable };
  }
}

function parsedJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function keptFindingsPath(findings: Findings, deps: Pick<SummaryDeps, 'writeFindings'>): string | null {
  try {
    return deps.writeFindings?.(findings) ?? null;
  } catch {
    return null;
  }
}

function givenFindings(source: string, names: readonly string[], again: string, deps: SummaryDeps): FindingsRead {
  const input = findingsText(source, deps);
  if (input.ok === false) return findingsRefusal(input.message, again);
  const raw = parsedJson(input.text);
  if (raw.ok === false) return findingsRefusal(DISCOVERY_COPY.unreadable, again);
  const parsed = parseFindings(raw.value, names);
  if (!parsed.ok) return findingsRefusal(parsed.message, again);
  return { ok: true, findings: parsed.findings, ignored: parsed.ignored, findingsPath: keptFindingsPath(parsed.findings, deps) };
}

/** CAP-971: ends the Keep conversation waiting on this discovery with the summary; its id, or null when there is none. */
async function endedConversation(deps: Pick<SummaryDeps, 'endConversation'>, folder: LinkedFolder, summary: SetupSummary): Promise<string | null> {
  try {
    return (await deps.endConversation?.({ org: { id: folder.organizationId ?? null }, project: { id: folder.projectId, name: folder.projectName ?? null }, branch: { name: folder.activeBranch }, summary })) ?? null;
  } catch {
    return null;
  }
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
    writeFindings: (findings) => writeFindingsFile(process.cwd(), findings),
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
        ok: true, summary: outcome.summary, summary_display: summaryMarkdown(outcome.summary),
        ...(outcome.ignored !== undefined ? { ignored: outcome.ignored, findings_path: outcome.findingsPath ?? null, ...(outcome.findingsPath === null ? { warning: DISCOVERY_COPY.notKept } : {}) } : {}),
        ...(outcome.discover !== undefined ? { discover: outcome.discover } : {}),
        ...(outcome.conversation !== undefined ? { conversation: { flow_id: outcome.conversation, state: 'done' } } : {}),
      };
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  console.log(summaryLines(outcome.summary).join('\n'));
  if (outcome.kept === false) console.log(`\n${DISCOVERY_COPY.none}\n\n${SUMMARY_COPY.rediscoverPrompt(binName(options.devMode === true))}`);
  if (outcome.findingsPath === null) console.log(`\n${DISCOVERY_COPY.notKept}`);
}
