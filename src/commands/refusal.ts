/**
 * The shared refusal: one coded stop, on the right stream. `projectLifecycleCommand.ts` and `pairAgentCommand.ts`
 * both end through it, so an elicitation rides in the same `{ok:false, code, error, ...extra}` object everywhere.
 */

import { withInstructions } from '../ui/elicitation';
import { scrub, scrubValue } from '../utils/scrub';
import { startAgentSignInInstead } from '../auth/agentSignIn';

export interface Refusal {
  readonly code: string;
  readonly message: string;
  readonly exitCode: number;
  /** Extra structured fields for `--json` (the token list, the ambiguous ids). */
  readonly extra?: Readonly<Record<string, unknown>>;
  /** Extra prose lines for the human refusal. */
  readonly lines?: readonly string[];
}

/**
 * The one line a refusal prints under `--json`. CAP-930 streams this same line to Keep, so Keep shows exactly what the
 * agent got.
 */
export function refusalJson(r: Refusal): string {
  const extra = r.extra?.elicitation === undefined ? r.extra : { ...r.extra, elicitation: withInstructions(r.extra.elicitation) };
  return JSON.stringify({ ok: false, code: r.code, error: scrub(r.message), ...scrubValue(extra ?? {}, [], { shapes: false }) });
}

/**
 * The structured next step a coded error carries (`reason`, `next_command`), for printers that end the run on a caught
 * error: an agent branches on these fields, never on the message.
 */
export function nextStepOf(err: unknown): { readonly reason?: string; readonly next_command?: string } {
  const details = (err as { readonly details?: { readonly reason?: unknown; readonly next_command?: unknown } } | null)?.details;
  return {
    ...(typeof details?.reason === 'string' ? { reason: details.reason } : {}),
    ...(typeof details?.next_command === 'string' ? { next_command: details.next_command } : {}),
  };
}

/** The refusal on the right stream: JSON on stdout under `--json`, prose on stderr otherwise. Never returns. */
export function refuse(json: boolean, r: Refusal): never {
  // CAP-1039: a missing sign-in in an agent run starts the sign-in instead of stopping.
  startAgentSignInInstead(json, r.code, r.extra?.reason);
  if (json) {
    // One line, no indentation (CAP-959): an agent's shell tool cuts the middle out of a long output (a common one at
    // about 10,000 characters), and a setup form printed with indentation passed that, so the agent ran setup again
    // just to read the part it lost.
    // CAP-980: the message is scrubbed of values and secret shapes; the extra fields only of known values, because
    // they carry long random-looking strings on purpose (a QR's data URI, a fingerprint).
    console.log(refusalJson(r));
  } else {
    console.error(scrub(r.message));
    (r.lines ?? []).forEach((l) => console.error(scrub(l)));
  }
  return process.exit(r.exitCode);
}

export type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** Runs `fn` and returns what it threw as a value, so a refusal's `process.exit` is never caught by the code that raised it. */
export async function settle<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  return fn().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}
