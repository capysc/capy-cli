/**
 * CAP-980 (spec process doc §5.4): no plaintext material in any error, log line, JSON result or Keep note.
 *
 * The one scrubber for every output path that can carry text Capy did not write itself: a platform CLI's stderr, an
 * API's error message, a thrown error's `message` (Node's JSON.parse errors quote the text they failed on), and the
 * CLI output Keep streams (CAP-930). Two layers:
 *
 * - **Known values.** Every value the CLI reads from an env file or decrypts, and every key it decrypts with, is
 *   remembered for this process (`rememberSecrets`) and replaced wherever it appears, in its raw, JSON-escaped and
 *   URL-encoded spellings.
 * - **Shapes.** Text that looks like secret material is masked even when no value is known: PEM blocks, JWTs, vendor
 *   token prefixes, bearer and basic credentials, URL passwords, the conversation pin `#k=`, `NAME=value` lines,
 *   and long high-entropy runs.
 *
 * Identifiers stay readable: UUIDs, error codes, variable names, hosts and paths are left alone, so a scrubbed error
 * still says what failed and what to do next.
 */

import { realpathSync } from 'fs';
export const REDACTED = '[redacted]';

/** Values shorter than this are not secrets anyone could act on, and replacing them would garble ordinary text. */
const MIN_KNOWN_LENGTH = 4;
/** Known values shorter than this are only replaced as a whole word, so `1234` does not eat a port in `:12345`. */
const WHOLE_WORD_BELOW = 8;

const remembered = new Set<string>();

/**
 * Whether a value read from an env file could be a secret worth removing everywhere. A `.env` also holds ordinary
 * config (`development`, `localhost`, `redis`, `3000`, `true`) that is spelled the same as branch names, hosts and
 * service ids Capy writes itself; removing those would corrupt output. So a remembered value is one of 6+ characters
 * that mixes at least two of lowercase, uppercase, digits and symbols, or any value of 20+ characters. A value passed
 * to `scrub` directly as `known` is always removed.
 */
export function secretLike(value: string): boolean {
  if (value.length >= 20) return true;
  if (value.length < 6) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(value)).length;
  return classes >= 2;
}

/** Remembers values for this process: every later `scrub` removes them. Values that are not `secretLike` are ignored. */
export function rememberSecrets(values: Iterable<string | null | undefined>): void {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (secretLike(trimmed)) remembered.add(trimmed);
  }
}

/** For tests: forgets every remembered value. */
export function forgetSecretsForTest(): void {
  remembered.clear();
}

/** The values of an env file's text (`NAME=value` lines, quotes removed), for `rememberSecrets` or `scrub`. */
export function knownSecretsFromEnv(content: string): string[] {
  const values: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[1]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (value.length > 0) values.push(value);
  }
  return values;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The spellings a value can take in output: raw, inside a JSON string, URL-encoded, and each line of a multi-line one. */
function spellings(value: string): string[] {
  const out = new Set<string>([value]);
  const json = JSON.stringify(value).slice(1, -1);
  out.add(json);
  try { out.add(encodeURIComponent(value)); } catch { /* lone surrogate: the raw spelling still applies */ }
  for (const line of value.split(/\r?\n/)) if (line.trim().length >= WHOLE_WORD_BELOW) out.add(line.trim());
  return [...out].filter((s) => s.length >= MIN_KNOWN_LENGTH);
}

/** One known spelling removed from `text`: whole words only when it is short. */
const removeSpelling = (text: string, s: string): string => {
  if (!text.includes(s)) return text;
  return s.length < WHOLE_WORD_BELOW
    ? text.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(s)}(?![A-Za-z0-9_])`, 'g'), REDACTED)
    : text.split(s).join(REDACTED);
};

/**
 * CAP-985: the folders this process works in are its own, authoritative locations, never secrets. An `.env` value
 * can be spelled like a folder name (`DD_SERVICE=ferry-ops` in a folder named ferry-ops); removing it inside the
 * folder's own path turned `answer.wait --folder .../ferry-ops` into `.../[redacted]`, a command no agent can run.
 */
function ownPaths(): readonly string[] {
  const cwd = ((): string | null => { try { return process.cwd(); } catch { return null; } })();
  if (cwd === null) return [];
  const real = ((): string | null => { try { return realpathSync(cwd); } catch { return null; } })();
  return [...new Set([cwd, ...(real === null ? [] : [real])])].filter((p) => p.length > 1);
}

/** `text` split around every occurrence of the protected paths: odd parts are the paths themselves. */
function splitAround(text: string, paths: readonly string[]): readonly string[] {
  const ordered = [...paths].sort((a, b) => b.length - a.length);
  if (ordered.length === 0) return [text];
  const pattern = new RegExp(`(${ordered.map(escapeRegExp).join('|')})`, 'g');
  return text.split(pattern);
}

function replaceKnown(text: string, known: Iterable<string>): string {
  const all = new Set<string>([...known].flatMap((value) => spellings(value)));
  // Longest first, so a value that contains another is removed whole.
  const ordered = [...all].sort((a, b) => b.length - a.length);
  const scrubPart = (part: string): string => ordered.reduce(removeSpelling, part);
  // The process's own folder paths are kept as they are; everything around them is scrubbed.
  return splitAround(text, ownPaths()).map((part, index) => (index % 2 === 1 ? part : scrubPart(part))).join('');
}

/** Shapes of secret material, each replaced whole (or, where a group is named, only that part). */
const SHAPES: ReadonlyArray<{ readonly pattern: RegExp; readonly keep?: (match: string, ...groups: string[]) => string }> = [
  // PEM blocks: private keys, certificates.
  { pattern: /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g },
  // JSON Web Tokens.
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g },
  // Vendor tokens with a known prefix.
  { pattern: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { pattern: /\bglpat-[A-Za-z0-9_-]{16,}/g },
  { pattern: /\bnpm_[A-Za-z0-9]{30,}/g },
  { pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  // Credentials in headers and URLs: the scheme and host stay.
  { pattern: /\b([Bb]earer)\s+[A-Za-z0-9._~+/=-]{8,}/g, keep: (_m, scheme) => `${scheme} ${REDACTED}` },
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, keep: (_m, scheme) => `${scheme}${REDACTED}@` },
  // The conversation pin in a Keep link's fragment.
  { pattern: /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.v1\.[A-Za-z0-9_-]{80}/g, keep: () => REDACTED },
  { pattern: /#k=[A-Za-z0-9_-]{20,}/g, keep: () => `#k=${REDACTED}` },
  // `NAME=value` and `"NAME": "value"` for names that say they hold a secret.
  {
    pattern: /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE|API_?KEY|ACCESS_?KEY|CREDENTIAL|DSN|DATABASE_URL|CONNECTION_STRING)[A-Za-z0-9_]*)(\s*=\s*["']?|"\s*:\s*")(?!\[redacted\])([^\s"'`,}]{4,})/gi,
    keep: (_m, name, sep) => `${name}${sep}${REDACTED}`,
  },
  // `password: value` in YAML or prose, for lowercase secret names (uppercase `CODE: message` is an error code).
  {
    pattern: /\b([a-z_]*(?:password|passwd|passphrase|secret|token|api_?key|access_?key)[a-z_]*)(\s*:\s+)(?!\[redacted\])([^\s"'`,}]{4,})/g,
    keep: (_m, name, sep) => `${name}${sep}${REDACTED}`,
  },
  // `.env` lines, whatever the name: the name stays, the value goes.
  { pattern: /^(\s*(?:export\s+)?[A-Z_][A-Z0-9_]*=)(?!\[redacted\])\S.*$/gm, keep: (_m, head) => `${head}${REDACTED}` },
];

/** A run of 32+ base64/hex characters with no dash (so UUIDs, which have dashes, stay) and mixed character classes. */
const HIGH_ENTROPY = /[A-Za-z0-9+/_=]{32,}/g;

function looksRandom(run: string): boolean {
  // Pure hex is left alone: commit SHAs and deploy ids are hex and must stay readable in a next step.
  if (/^[0-9a-f]+$/i.test(run)) return false;
  // Upper, lower and digits together, and at most two slashes (a path has more, base64 rarely does).
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(run)).length;
  return classes === 3 && run.replace(/[^/]/g, '').length <= 2;
}

function replaceShapes(text: string): string {
  let out = text;
  for (const { pattern, keep } of SHAPES) {
    out = out.replace(pattern, (match: string, ...groups: unknown[]) =>
      keep ? keep(match, ...(groups.filter((g) => typeof g === 'string') as string[])) : REDACTED);
  }
  return out.replace(HIGH_ENTROPY, (run) => (looksRandom(run) ? REDACTED : run));
}

/**
 * The text with every known secret value and every secret-shaped string removed. `known` adds values to the ones
 * remembered for this process (env values, decrypted values, keys).
 */
export function scrub(text: string, known: Iterable<string> = []): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  const values = new Set<string>(remembered);
  for (const value of known) if (typeof value === 'string' && value.trim().length >= MIN_KNOWN_LENGTH) values.add(value.trim());
  return replaceShapes(replaceKnown(text, values));
}

/**
 * Only the known values removed, no shapes: for structured output that may legitimately hold long random-looking
 * strings (a QR's data URI, a hash), such as a JSON result's extra fields.
 */
export function scrubKnown(text: string, known: Iterable<string> = []): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  const values = new Set<string>(remembered);
  for (const value of known) if (typeof value === 'string' && value.trim().length >= MIN_KNOWN_LENGTH) values.add(value.trim());
  return replaceKnown(text, values);
}

/** An error's message, scrubbed: what to show for a thrown error Capy did not raise itself. */
export function scrubError(error: unknown, known: Iterable<string> = []): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : (() => {
    try { return JSON.stringify(error); } catch { return String(error); }
  })();
  return scrub(message ?? '', known);
}

/**
 * Every string inside `value` scrubbed, keeping its shape: for a JSON result or a Keep note body. Object keys are
 * kept (they are names, never values). An Error becomes `{ name, message, code? }` with the message scrubbed.
 */
export function scrubValue<T>(value: T, known: Iterable<string> = [], opts: { readonly shapes?: boolean } = {}): T {
  const knownList = [...known];
  const one = opts.shapes === false ? scrubKnown : scrub;
  const seen = new WeakMap<object, unknown>();
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return one(v, knownList);
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return seen.get(v);
    if (v instanceof Error) {
      const code = (v as { code?: unknown }).code;
      return { name: v.name, message: one(v.message, knownList), ...(typeof code === 'string' ? { code } : {}) };
    }
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      seen.set(v, out);
      for (const item of v) out.push(walk(item));
      return out;
    }
    const out: Record<string, unknown> = {};
    seen.set(v, out);
    for (const [k, item] of Object.entries(v)) out[k] = walk(item);
    return out;
  };
  return walk(value) as T;
}
