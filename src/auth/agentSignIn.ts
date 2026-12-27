/**
 * CAP-1039 (spec 3t): an agent never signs in any other way than the device grant, and never has to know a command for
 * it. A run with nobody at a terminal (`--json`, `--non-tty`, or no terminal on stdin) that stops for a missing sign-in
 * starts a device grant for pairing or session renewal, based on the local organization keys, and hands back its link
 * (with the QR, sections 3e and 3q) instead of the refusal. Paste-back code included: the grant is the same one.
 *
 * Only a refusal starts it. A check that just looks for a session never does, so no probe leaves a sign-in pending.
 *
 * The refusal printers are synchronous and never return, so the grant is started by running this same CLI as
 * `--remote --json` in a child process and printing what it answered.
 */
import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { CapyError, ERROR_CODES } from '../types/index';
import { noTerminalTyped, requestedOrg } from '../core/requestedOrg';
import { isDevBuild } from '../config/prodPins';
import { isInteractive } from '../ui/interactive';
import { commandLine } from '../commands/agentConfirm';
import { binName } from '../commands/binName';
import { refusalJson } from '../commands/refusal';
import { scrub } from '../utils/scrub';

/** The failure reasons that mean "nobody is signed in here", as opposed to an offline machine or a failing service. */
const MISSING_SIGN_IN: ReadonlySet<string> = new Set(['no_session', 'session_ended']);

/** How long starting the sign-in may take. */
const START_TIMEOUT_MS = 60_000;

/** Set on the child run, so it can never start another one. */
const CHILD_RUN = 'CAPY_AGENT_SIGN_IN_CHILD';

/** COPY-FLAG */
export const AGENT_SIGN_IN_STARTED = 'Show the human this Keep link and follow the requested sign-in or pairing steps. Once approved, run your command again (`rerun`).';

/** Whether this run is the sign-in an agent's command started by itself (the child run). */
export function startedByAgentCommand(): boolean {
  return process.env[CHILD_RUN] === '1';
}

export function isMissingSignIn(code: unknown, reason: unknown): boolean {
  return code === ERROR_CODES.AUTH_FAILED && typeof reason === 'string' && MISSING_SIGN_IN.has(reason);
}

/** Whether this refusal is replaced by a started sign-in: a missing sign-in, in a run with nobody at a terminal. */
export function startsAgentSignIn(code: unknown, reason: unknown): boolean {
  if (code !== ERROR_CODES.ORG_KEYS_MISSING && !isMissingSignIn(code, reason)) return false;
  if (process.argv.includes('--dry-run')) return false;
  if (process.env[CHILD_RUN] === '1' || process.env.CAPY_TEST_NO_AGENT_SIGN_IN === '1') return false;
  return !isInteractive(noTerminalTyped());
}

/** This CLI's own command line, for the child: the script path only when there is one on disk (not in a compiled binary). */
function selfArgs(): readonly string[] {
  const script = process.argv[1];
  return script !== undefined && script !== process.execPath && existsSync(script) ? [...process.execArgv, script] : [];
}

function asObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The child's answer: its whole output when that is one JSON object (some refusals are indented), else its last line. */
function parsedAnswer(text: string): Record<string, unknown> | undefined {
  const whole = asObject(text.trim());
  if (whole !== undefined) return whole;
  const last = text.trim().split('\n').filter((l) => l.trim() !== '').at(-1);
  return last === undefined ? undefined : asObject(last);
}

/** The PNG QR's file, when the link carries one (sections 3e and 3q). */
function qrFile(e: Record<string, unknown>): string | undefined {
  const file = ((e.qr as Record<string, unknown> | undefined)?.image as Record<string, unknown> | undefined)?.file;
  return typeof file === 'string' ? file : undefined;
}

/** Prose for a run without `--json`: the link's fields, one per line. */
function proseLines(body: Record<string, unknown>): readonly string[] {
  const e = body.elicitation as Record<string, unknown> | undefined;
  if (e === undefined) return [String(body.error ?? '')];
  const answer = e.answer as Record<string, unknown> | undefined;
  return [
    String(body.error ?? ''),
    `Link: ${String(e.url ?? '')}`,
    `Code: ${String(e.code ?? '')}`,
    ...(e.fingerprint === undefined ? [] : [`Fingerprint: ${String(e.fingerprint)}`]),
    `Expires: ${String(e.expires_at ?? '')}`,
    ...(qrFile(e) === undefined ? [] : [`QR (PNG): ${qrFile(e)}`]),
    ...(answer?.wait === undefined ? [] : [`Then run: ${String(answer.wait)}`]),
    ...(body.rerun === undefined ? [] : [`Once signed in, run again: ${String(body.rerun)}`]),
  ];
}

/**
 * Starts the automatic device grant and ends the run with its answer: exit 3 and the link when it
 * started. A start that fails ends with that failure's own code and next step, never silently.
 */
export function startAgentSignInAndExit(json: boolean, missingKeys = false, bringsKeys = false): never {
  const devMode = isDevBuild();
  const run = spawnSync(process.execPath, [...selfArgs(), '--remote', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, [CHILD_RUN]: '1', CAPY_AGENT_ORG_HINT: requestedOrg() ?? '', CAPY_AGENT_MISSING_KEYS: missingKeys ? '1' : '0', CAPY_AGENT_BRINGS_KEYS: bringsKeys ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    // Starting a grant is one request to Keep; a hung start must not hang the command.
    timeout: START_TIMEOUT_MS,
  });
  const answered = parsedAnswer(run.stdout ?? '');
  const exitCode = typeof run.status === 'number' ? run.status : 1;
  if (answered === undefined) {
    const next = missingKeys ? `${binName(devMode)} pair --json` : scrub(commandLine(devMode, process.argv.slice(2)));
    const failed = {
      code: ERROR_CODES.AUTH_FAILED,
      message: `Keep could not start authentication. Retry \`${next}\`.`, // COPY-FLAG
      exitCode: 1,
      extra: { reason: missingKeys ? 'missing_keys' : 'no_session', next_command: next },
    };
    if (json) console.log(refusalJson(failed));
    else console.error(scrub(failed.message));
    return process.exit(1);
  }
  const started = answered.code === ERROR_CODES.PAIR_APPROVAL_PENDING;
  const body = started ? { ...answered, error: AGENT_SIGN_IN_STARTED, rerun: scrub(commandLine(devMode, process.argv.slice(2))) } : answered;
  if (json) console.log(JSON.stringify(body));
  else proseLines(body).forEach((line) => console.error(scrub(line)));
  return process.exit(exitCode);
}

/**
 * For a refusal printer: when this refusal is a missing sign-in in an agent run, start the sign-in instead.
 * `bringsKeys`: the command supplies the keys itself, so it only signs in (CAP-1250).
 */
export function startAgentSignInInstead(json: boolean, code: unknown, reason: unknown, bringsKeys = false): void {
  if (startsAgentSignIn(code, reason)) startAgentSignInAndExit(json, code === ERROR_CODES.ORG_KEYS_MISSING, bringsKeys);
}

/**
 * The sign-in failure a command throws when it cannot go on without a session. In an agent run whose sign-in is
 * missing, the device grant starts here instead and the run ends with its link, so every printer downstream is covered.
 */
export function signInRequired(message: string, details: Record<string, unknown>): CapyError {
  startAgentSignInInstead(noTerminalTyped(), ERROR_CODES.AUTH_FAILED, details.reason);
  return new CapyError(message, ERROR_CODES.AUTH_FAILED, details);
}

/** For a printer that ends the run on a caught error: a coded missing sign-in in an agent run starts the sign-in instead. */
export function startAgentSignInForError(json: boolean, err: unknown): void {
  if (!(err instanceof CapyError)) return;
  startAgentSignInInstead(json, err.code, (err.details as { readonly reason?: unknown } | undefined)?.reason);
}
