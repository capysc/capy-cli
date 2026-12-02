/**
 * CAP-983 (spec 3o): the handoff secret a pairing's Keep tab sealed to this CLI with the keys.
 *
 * It lives in this process's memory only, for the `capy setup --code` run that finished the pairing, and is never
 * written to disk: a later run has none and setup gives the conversation link as before. One secret per pairing, bound
 * to the org and account the pairing installed keys for, and taken (cleared) by the first conversation that uses it.
 */
import { Buffer } from 'node:buffer';

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;
let held: { readonly orgId: string; readonly userId: string; readonly secret: Buffer } | null = null;

/** Keeps the sealed `handoff` field once the pairing's keys are installed. Anything but exactly 32 bytes is ignored. */
export function rememberHandoff(orgId: string, userId: string, field: unknown): void {
  if (typeof field !== 'string' || !B64URL_32.test(field)) return;
  const secret = Buffer.from(field, 'base64url');
  if (secret.length !== 32 || secret.toString('base64url') !== field) return;
  held?.secret.fill(0);
  held = { orgId, userId, secret };
}

/** The secret for this org and account, removed from memory as it is handed over. Null when there is none. */
export function takeHandoff(orgId: string, userId: string): Buffer | null {
  if (!held || held.orgId !== orgId || held.userId !== userId) return null;
  const { secret } = held;
  held = null;
  return secret;
}

/** Tests only. */
export function forgetHandoff(): void {
  held?.secret.fill(0);
  held = null;
}
