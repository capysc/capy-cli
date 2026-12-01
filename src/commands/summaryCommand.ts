/**
 * `capy summary` (CAP-952, spec 3k §6.1): what this folder has hooked up, in two sections, Detected services and Detected Deployment Targets.
 * The terminal gets the table; `--json` gets `summary`, `summary_path` and `summary_display`, the same as `capy setup` ends with.
 * Both write the full summary file, `.capy/summary.md`. Names only, never a value; nothing is sent anywhere.
 */
import { CapyError, ERROR_CODES } from '../types/index';
import { printStepFailure, STEP_FAILURE_COPY, stepFailure, type StepFailure } from '../core/stepFailure';
import { setupSummary, summaryLines, summaryMarkdown, SUMMARY_COPY, type SetupSummary } from '../core/summary';
import { readFileSync, statSync } from 'fs';
import { targetFor, type Discovery, type DiscoveredTarget } from '../core/discovery/scan';
import { DISCOVERY_COPY, discoverStep, foundInfrastructure, parseFindings, type DeploymentTarget, type Findings, type FindingsIgnored } from '../core/discovery/findings';
import { readFindingsFile, writeFindingsFile } from '../core/discoveryFile';
import { realDeps, recordServicesOrNone, summaryFileOrNone, type LinkedFolder, type SetupDeps } from './setupCommand';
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

export type SummaryDeps = Pick<SetupDeps, 'linked' | 'discovery' | 'envNames' | 'writeSummary' | 'recordServices' | 'recordDeployTargets'> & Partial<FindingsDeps>;

export type SummaryOutcome =
  | {
    readonly kind: 'done';
    readonly summary: SetupSummary;
    readonly path: string | null;
    /** CAP-971: no findings are kept yet, so the summary has every name under Other and the agent gets `discover`. */
    readonly discover?: Readonly<Record<string, unknown>>;
    /** False when no findings are kept yet: the summary is every name under Other. */
    readonly kept?: boolean;
    /** CAP-976: the code when the summary's services could not be recorded in keep.lock for Keep's home card. */
    readonly servicesNotRecorded?: string;
    /** CAP-980: steps that failed without failing the summary, each with its code and recovery. Never dropped. */
    readonly failures?: { readonly services?: StepFailure; readonly conversation?: StepFailure; readonly scan?: StepFailure };
    /** After `--findings`: what was left out, and where the findings were kept (null when they couldn't be). */
    readonly ignored?: FindingsIgnored;
    readonly findingsPath?: string | null;
    /** The Keep conversation the summary ended, when one was waiting on this discovery. */
    readonly conversation?: string;
  }
  | { readonly kind: 'refusal'; readonly code: string; readonly message: string; readonly next_command: string };

type SummaryRefusal = Extract<SummaryOutcome, { kind: 'refusal' }>;

/** The findings this run uses: the `--findings` given (refused when unusable), else the ones kept last. */
type FindingsRead =
  | { readonly ok: true; readonly findings: Findings | undefined; readonly ignored?: FindingsIgnored; readonly findingsPath?: string | null }
  | { readonly ok: false; readonly refusal: SummaryRefusal };

export async function summaryOutcome(options: SummaryOptions, deps: SummaryDeps): Promise<SummaryOutcome> {
  const folder = await linkedOrNone(deps);
  if (folder.projectId === undefined) {
    const next = `${binName(options.devMode === true)} setup --json`;
    return { kind: 'refusal', code: ERROR_CODES.NO_KEEP_FILE, message: `This folder is not set up with Capy yet. Run \`${next}\` to set it up.`, next_command: next }; // COPY-FLAG
  }
  const unread: string[] = [];
  const names = envNamesOrNone(deps, unread);
  const bin = binName(options.devMode === true);
  const again = DISCOVERY_COPY.command(bin);
  const read = options.findings !== undefined ? givenFindings(options.findings, names, again, deps) : keptFindings(names, deps, unread);
  if (read.ok === false) return read.refusal;
  const { findings, ignored, findingsPath } = read;
  const scan = scanOrNone(deps, unread);
  // CAP-971: the summary is the agent's findings, never the fixed scan. With none kept yet, every name is under Other
  // and no deployment is shown, and the agent is handed the discovery step with the scan as its suggestions.
  const infrastructure = findings !== undefined && deps.target !== undefined ? foundInfrastructure(findings, scan?.infrastructure ?? [], deps.target) : [];
  const summary = setupSummary({ project: folder.projectName ?? null, org: null, branch: folder.activeBranch, names, discovery: { infrastructure }, ...(findings !== undefined ? { findings } : { groupServices: false }) });
  // Without `--findings`, the discovery step is handed back so the agent can run discovery (again). With no findings
  // kept yet, an agent gets only that step: a summary of every name under Other is no answer.
  const discover = options.findings === undefined && scan !== undefined ? discoverStep(scan, names, again) : undefined;
  if (findings === undefined && discover !== undefined && options.json) return { kind: 'done', summary, path: null, discover, kept: false };
  const path = summaryFileOrNone(deps, summary);
  // CAP-976: only a summary built from findings records keep.lock's services. Without findings every name is under
  // Other, and recording that empty list would replace the services the agent's findings recorded.
  const notRecorded = findings !== undefined ? await recordServicesOrNone(deps, summary) : undefined;
  // CAP-979: discovery's stage of deploy.json: a minimal target per deployment in the validated findings. CAP-981:
  // never from the summary, which is presentation only.
  const deployTargets = findings !== undefined && folder.activeBranch ? await recordDeployTargetsOrNone(deps, findings, folder.activeBranch, bin) : undefined;
  let conversation: string | null = null;
  let conversationFailure: StepFailure | undefined;
  if (options.findings !== undefined && deps.endConversation !== undefined) {
    try {
      conversation = await deps.endConversation({ org: { id: folder.organizationId ?? null }, project: { id: folder.projectId, name: folder.projectName ?? null }, branch: { name: folder.activeBranch }, summary });
    } catch (err) {
      // CAP-980: no open conversation is null, not a throw; a throw is a Keep page left waiting, and it is said.
      conversationFailure = stepFailure(err instanceof CapyError ? err.code : ERROR_CODES.CONVERSATION_END_NOT_SENT, STEP_FAILURE_COPY.conversationNotEnded, bin, null);
    }
  }
  const failures = {
    ...(notRecorded !== undefined ? { services: stepFailure(notRecorded, STEP_FAILURE_COPY.servicesNotRecorded, bin, `${bin} summary --json`) } : {}),
    ...(deployTargets !== undefined ? { deploy_targets: deployTargets } : {}),
    ...(conversationFailure !== undefined ? { conversation: conversationFailure } : {}),
    ...(unread.length > 0 ? { scan: stepFailure(unread[0]!, STEP_FAILURE_COPY.scanIncomplete, bin, again) } : {}),
  };
  return { kind: 'done', summary, path, kept: findings !== undefined, ...(notRecorded !== undefined ? { servicesNotRecorded: notRecorded } : {}), ...(Object.keys(failures).length > 0 ? { failures } : {}), ...(conversation !== null ? { conversation } : {}), ...(discover !== undefined ? { discover } : {}), ...(ignored !== undefined ? { ignored, findingsPath: findingsPath ?? null } : {}) };
}

/** CAP-979: adds discovery's minimal deploy targets and sends deploy.json; a failure is returned, never thrown. */
async function recordDeployTargetsOrNone(deps: Pick<SummaryDeps, 'recordDeployTargets'>, findings: Findings, branch: string, bin: string): Promise<StepFailure | undefined> {
  try {
    return await deps.recordDeployTargets?.(findings.deployments.map((d) => d.target), branch);
  } catch (err) {
    return stepFailure(err instanceof CapyError ? err.code : ERROR_CODES.INVALID_FORMAT, STEP_FAILURE_COPY.deployTargetsNotWritten, bin, `${bin} summary --json`);
  }
}

async function linkedOrNone(deps: Pick<SummaryDeps, 'linked'>): Promise<LinkedFolder> {
  try {
    return await deps.linked();
  } catch {
    return { activeBranch: null };
  }
}

/** CAP-980: an unreadable source still gives an empty list, but its code goes into `unread`, so the run says so. */
function envNamesOrNone(deps: Pick<SummaryDeps, 'envNames'>, unread: string[]): readonly string[] {
  try {
    return deps.envNames?.() ?? [];
  } catch (err) {
    unread.push(unreadCode(err));
    return [];
  }
}

function unreadCode(err: unknown): string {
  return err instanceof CapyError ? err.code : ERROR_CODES.SCAN_INCOMPLETE;
}

function scanOrNone(deps: Pick<SummaryDeps, 'discovery'>, unread: string[]): Discovery | undefined {
  try {
    return deps.discovery();
  } catch (err) {
    unread.push(unreadCode(err));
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

function keptFindings(names: readonly string[], deps: Pick<SummaryDeps, 'readFindings'>, unread: string[]): FindingsRead {
  try {
    return { ok: true, findings: deps.readFindings?.(names) };
  } catch (err) {
    // Kept findings that can't be read are not "none kept": the run says so, and the agent runs discovery again.
    unread.push(unreadCode(err));
    return { ok: true, findings: undefined };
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
        ...(outcome.failures?.services !== undefined ? { services_recorded: outcome.failures.services } : {}),
        ...(outcome.failures?.conversation !== undefined ? { keep_not_told: outcome.failures.conversation } : {}),
        ...(outcome.failures?.scan !== undefined ? { scan_incomplete: outcome.failures.scan } : {}),
      };
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  console.log(summaryLines(outcome.summary).join('\n'));
  if (outcome.path !== null) console.log(`\n${SUMMARY_COPY.fullSummaryAt(outcome.path)}`);
  if (outcome.kept === false) console.log(`\n${DISCOVERY_COPY.none}\n\n${SUMMARY_COPY.rediscoverPrompt(binName(options.devMode === true))}`);
  if (outcome.findingsPath === null) console.log(`\n${DISCOVERY_COPY.notKept}`);
  for (const failure of Object.values(outcome.failures ?? {})) printStepFailure(failure);
}
