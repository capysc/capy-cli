import { ERROR_CODES } from '../types/index';
import { scrub } from '../utils/scrub';

/**
 * CAP-980 (spec process doc §5.4): a step that does not block the command it runs in (recording services, sending
 * deploy.json, ending the Keep conversation, wrapping scripts, revoking a replaced token) still reports its failure.
 * It is never dropped. The failure has a code, a sentence and the command that recovers, the same for the terminal,
 * an agent (the JSON result) and Keep (a From Agent note).
 */
export interface StepFailure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  /**
   * What to run to recover. A fresh agent with no memory of this run can follow it from the output alone. Null only
   * when nothing can or needs to be run, and the message says so.
   */
  readonly next_command: string | null;
}

/** The steps that can fail without failing their command, and what each one's failure means. */
export const STEP_FAILURE_COPY = {
  servicesNotRecorded: 'The detected services were not recorded in Capy, so Keep does not show them yet.', // COPY-FLAG
  deployConfigNotSent: 'The deploy targets in .capy/deploy.json were not sent to Capy, so Keep does not show them yet.', // COPY-FLAG
  deployTargetsNotWritten: 'The detected deployments could not be added to .capy/deploy.json, so Keep does not show them yet.', // COPY-FLAG
  conversationNotEnded: 'Setup is complete in this folder, but Keep was not told, so its page may still say it is working until the conversation expires. Nothing needs to be run.', // COPY-FLAG
  scanIncomplete: 'Part of this folder could not be read, so some services may be missing from the summary.', // COPY-FLAG
  scriptsNotWired: 'package.json could not be changed, so its scripts do not run with Capy yet.', // COPY-FLAG
  tokensNotRevoked: (n: number): string => `${n} replaced deploy ${n === 1 ? 'token was' : 'tokens were'} not revoked and still work.`, // COPY-FLAG
  hooksNotInstalled: 'The git hooks that keep .env in step after a checkout or merge were not installed.', // COPY-FLAG
  /** The sentence after a failure whose code says this machine is signed out. */
  signInFirst: (bin: string, retry: string): string => `Sign in with \`${bin} pair --json\`, then run \`${retry}\`.`, // COPY-FLAG
  /** The sentence after a failure that running the same thing again can fix. */
  tryAgain: (retry: string): string => `Run \`${retry}\` to try again.`, // COPY-FLAG
} as const;

/**
 * Silent sign-in answers in its own lowercase codes (`session_ended`, `network`, ...). A step failure carries a CLI
 * error code, so an agent can branch on it like any other.
 */
export function stepCode(code: string): string {
  switch (code) {
    case 'network': return ERROR_CODES.NETWORK_ERROR;
    case 'server_error': return ERROR_CODES.SERVICE_ERROR;
    case 'org_not_found': return ERROR_CODES.ORG_NOT_FOUND;
    case 'no_session':
    case 'session_ended':
      return ERROR_CODES.AUTH_FAILED;
    default:
      return code;
  }
}

const SIGNED_OUT: ReadonlySet<string> = new Set([ERROR_CODES.AUTH_FAILED, ERROR_CODES.MEMBERSHIP_REVOKED]);

/** The failure of one step, with its recovery: sign in first when the code says signed out, else run `retry` again. */
export function stepFailure(rawCode: string, message: string, bin: string, retry: string | null): StepFailure {
  const code = stepCode(rawCode);
  if (retry === null) return { ok: false, code, message: scrub(message), next_command: null };
  const next = SIGNED_OUT.has(code) ? `${bin} pair --json && ${retry}` : retry;
  const hint = SIGNED_OUT.has(code) ? STEP_FAILURE_COPY.signInFirst(bin, retry) : STEP_FAILURE_COPY.tryAgain(retry);
  return { ok: false, code, message: scrub(`${message} ${hint}`), next_command: next };
}

/** The terminal's line for a step failure: on stderr, so a command's JSON on stdout stays one object. */
export function printStepFailure(failure: StepFailure): void {
  console.error(`! ${failure.message} (${failure.code})`);
  if (failure.next_command !== null) console.error(`  next: ${failure.next_command}`);
}
