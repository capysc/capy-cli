/**
 * The block of lines Capy owns inside a platform that keeps all of a service's
 * variables in one dotenv text. Nothing here knows a provider: which text to
 * read and how it is written back belong to the caller.
 */
import { parse as parseDotenv } from 'dotenv';
import { hashValue } from '../sync/compareSecrets';
import type { SeenResolutions, TargetConflict, TargetResolution } from '../sync/conflicts';

/** Exact marker lines around the block Capy owns inside a platform's variables text. */
export const MANAGED_BEGIN = '# capy:managed:begin — written by `capy deploy`, do not edit';
export const MANAGED_END = '# capy:managed:end';


export type EnvMergeProblemCode = 'malformed_block' | 'reserved_outside_block';

export interface EnvMergeProblem {
  code: EnvMergeProblemCode;
  names: readonly string[];
}


export interface EnvSplit {
  /** Text before the Capy block, byte for byte (the WHOLE env when no block was found). */
  before: string;
  /** Text after the Capy block, byte for byte (empty when no block was found). */
  after: string;
  /** Whether a Capy-managed block was found. */
  hadBlock: boolean;
  /**
   * The line ending found inside/around the existing block (right after the
   * begin marker). Only set when `hadBlock` is true — a replace reuses this
   * rather than guessing, so the block's own framing never drifts across
   * repeated writes.
   */
  blockEol?: '\n' | '\r\n';
}

interface RawLine {
  content: string;
  eol: '' | '\n' | '\r\n';
}

/**
 * Every line of `text`, each paired with its OWN original terminator (`''`
 * for a final unterminated line). One-to-one with `text.split(/\r?\n/)` —
 * same length, same content per index — but keeps the byte each line
 * actually ended with, which a plain `.split()` throws away.
 */
function splitPreservingEol(text: string): readonly RawLine[] {
  const m = /\r\n|\n/.exec(text);
  if (!m) return [{ content: text, eol: '' }];
  const eol = m[0] as '\n' | '\r\n';
  return [{ content: text.slice(0, m.index), eol }, ...splitPreservingEol(text.slice(m.index + eol.length))];
}

/** The more common line ending in `text`; `\n` when there's no clear majority or no line ending at all. */
export function dominantEol(text: string): '\n' | '\r\n' {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const bareLf = (text.match(/\n/g)?.length ?? 0) - crlf;
  return crlf > bareLf ? '\r\n' : '\n';
}

/**
 * Split a platform's variables text into the text Capy owns and everything else. Exactly
 * zero or one well-formed block is accepted — anything else means someone
 * edited the markers, and guessing which lines are ours could delete theirs.
 *
 * `before`/`after` are exact substrings of the original text — never
 * re-joined, re-terminated, or trimmed — so a merge and
 * its revert can round-trip every byte outside the block.
 */
export function splitManagedBlock(env: string | null): EnvSplit | EnvMergeProblem {
  const text = env ?? '';
  const rawLines = splitPreservingEol(text);
  const begins = rawLines.flatMap((l, i) => (l.content.trim() === MANAGED_BEGIN ? [i] : []));
  const ends = rawLines.flatMap((l, i) => (l.content.trim() === MANAGED_END ? [i] : []));
  if (begins.length === 0 && ends.length === 0) {
    return { before: text, after: '', hadBlock: false };
  }
  if (begins.length !== 1 || ends.length !== 1 || ends[0] < begins[0]) {
    return { code: 'malformed_block', names: [] };
  }
  const offsetOf = (idx: number): number =>
    rawLines.slice(0, idx).reduce((acc, l) => acc + l.content.length + l.eol.length, 0);
  const beginStart = offsetOf(begins[0]);
  // Deliberately EXCLUDES the END line's own eol: that terminator belongs to
  // `after`, not to the consumed block span. `mergeManagedBlock` rebuilds the
  // block's 4 lines via `.join(eol)`, which never carries a trailing
  // terminator after the last line (END) — so if `after` didn't keep its own
  // leading eol, `before + newBlock + after` would lose exactly one line
  // ending every time a block gets replaced with real content following it
  // (the block's own tests hold fixtures for the byte-exact round trip
  // this buys: strip(merge(x)) === x, and a replace keeps `before`/`after`
  // byte-identical).
  const endEnd = offsetOf(ends[0]) + rawLines[ends[0]].content.length;
  return {
    before: text.slice(0, beginStart),
    after: text.slice(endEnd),
    hadBlock: true,
    blockEol: rawLines[begins[0]].eol || '\n',
  };
}

/**
 * The lines Capy does not own, ready for name/value parsing: CRLF-safe (no
 * line carries a trailing `\r`), same shape `envKeys`/`parseDotenvEntries`
 * always took. `splitManagedBlock`'s `before`/`after` stay byte-exact for
 * reconstruction; this is the parsing-only view over the same text.
 */
export function outsideLines(split: EnvSplit): readonly string[] {
  return (split.before + split.after).split(/\r?\n/);
}

// ── Names Capy keeps for itself ─────────────────────────────────────────

/**
 * The pair `capy run` reads in deployed mode for the project-key flow. Chosen
 * so a stale plaintext var of the same NAME the user already had on the
 * platform never wins over the decrypted value — see `capy run`'s precedence
 * rules in `runCommand.ts`. This variable holds the project key, so it is
 * `_PROJECT_KEY`. The blob variable is shared with `_DEPLOY_KEY` below.
 */
export const RUNTIME_PAIR = ['_SECRETS_BLOB', '_PROJECT_KEY'] as const;

/**
 * The pair `capy run` still reads for back-compat, in the platform's own
 * env-wins-over-blob precedence. No adapter writes these names anymore, but
 * a leftover pair from an older deploy is still a name Capy must never
 * silently collide with. (A platform whose variable names must start with a
 * letter is also delivered this pair, see `LETTER_FIRST_NAME_PLATFORMS`.)
 */
export const OLD_RUNTIME_PAIR = ['SECRETS_BLOB', 'PROJECT_KEY'] as const;

/**
 * The pair a newly minted deploy token ships: the blob, and `_DEPLOY_KEY`, the
 * RANDOM per-deploy key (never the project key) that opens only that blob
 * while the service still answers for the deploy. `_DEPLOY_KEY` is the
 * per-deploy key of this static path. `capy run` reads it ahead of
 * `_PROJECT_KEY` when both are set.
 */
export const DEPLOY_KEY_RUNTIME_PAIR = ['_SECRETS_BLOB', '_DEPLOY_KEY'] as const;

/** Every runtime-pair name, by exact name: an app variable must never collide with one. */
export const RESERVED_RUNTIME_NAMES: readonly string[] = [
  ...RUNTIME_PAIR,
  DEPLOY_KEY_RUNTIME_PAIR[1],
  ...OLD_RUNTIME_PAIR,
];

const KEY_VALUE_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export interface DotenvEntry {
  name: string;
  value: string;
}

/** Dotenv-style lines as name/value pairs. Comments and blanks skipped. */
export function parseDotenvEntries(lines: readonly string[]): readonly DotenvEntry[] {
  return lines.flatMap((line) => {
    const m = KEY_VALUE_LINE.exec(line);
    return m ? [{ name: m[1], value: m[2] }] : [];
  });
}

/** Variable names defined by dotenv-style lines. Comments and blanks ignored. */
export function envKeys(lines: readonly string[]): readonly string[] {
  return parseDotenvEntries(lines).map((e) => e.name);
}

/**
 * `before`/`after` concatenated, byte for byte — the raw text a real dotenv
 * parser (CRLF, quoting, comments, multi-line quoted values) should read,
 * as opposed to `outsideLines`' pre-split/pre-joined view used by the
 * naive name-only regex (`parseDotenvEntries`/`envKeys`). Never used for
 * reconstruction — that stays `splitManagedBlock`'s `before`/`after` fields
 * directly (see `mergeManagedBlock`/`stripManagedBlock`).
 */
export function outsideText(split: EnvSplit): string {
  return split.before + split.after;
}

/** Text that isn't blank or a comment, with no variable anyone can read: the provider is hiding what is there. Writing then would replace it. */
export const hidesVariables = (text: string | null): boolean =>
  (text ?? '').split(/\r?\n/).some((line) => line.trim() !== '' && !line.trim().startsWith('#')) && Object.keys(parseDotenv(text ?? '')).length === 0;

/**
 * Everything that must stop a deploy before anything is minted or written: an
 * edited/duplicated block, or a runtime pair (any generation's name) that Capy did
 * not write sitting outside the block — an unknown pair would be silently
 * replaced or would shadow ours.
 */
export function envProblems(env: string | null): EnvMergeProblem | null {
  const split = splitManagedBlock(env);
  if ('code' in split) return split;
  const keys = new Set(envKeys(outsideLines(split)));
  const reserved = RESERVED_RUNTIME_NAMES.filter((k) => keys.has(k));
  return reserved.length > 0 ? { code: 'reserved_outside_block', names: reserved } : null;
}


/**
 * Stable prefix `capy deploy` puts on a line it disabled — never deletes.
 * Chosen short and greppable; the trailing space keeps the original line's
 * own content readable immediately after it in the platform's dashboard.
 */
// COPY-FLAG: new on-disk marker text (not user-facing prose, but visible in the platform's dashboard).
export const CAPY_OFF_MARKER = '# capy:off ';

/** Characters that survive unquoted through both `dotenv` and Docker Compose unchanged. */
const BARE_SAFE_VALUE = /^[A-Za-z0-9_\-./:@,+=]+$/;

/** True when `value` is non-empty and made only of bare-safe characters. */
export function isBareSafeValue(value: string): boolean {
  return BARE_SAFE_VALUE.test(value);
}


/**
 * Render one arbitrary string as a `dotenv`-safe VALUE (the part after `=`,
 * quotes included) such that `dotenv.parse` on the rendered line reads back
 * exactly `value` — see the plain delivery tests for the
 * adversarial property test (and seeded fuzz test) this is built to satisfy.
 *
 * Bare when the value is only plain characters: a non-empty value made
 * entirely of `[A-Za-z0-9_\-./:@,+=]` is written UNQUOTED (`KEY=180`,
 * `KEY=https://x.y/z`) — nothing in it can be misread by `dotenv` or by
 * Docker Compose, so a dashboard shows the value exactly as it is.
 *
 * Quoted otherwise, because each of these breaks an unquoted value: `#`
 * starts a comment (dotenv cuts the value there); leading/trailing
 * whitespace is trimmed; a value that itself starts and ends with the same
 * quote character is re-stripped by `dotenv.parse`'s own quote-removal step;
 * and `$` is interpolated by Docker Compose in an unquoted value (so `$` is
 * deliberately NOT in the bare set). An empty value is also quoted, so the
 * line never reads as "no value".
 *
 * FIRST, independent of quoting: `dotenv.parse` normalizes every `\r\n` (and
 * a lone `\r`) to `\n` on the WHOLE input text before any quote-aware parsing
 * even starts (`lines.replace(/\r\n?/mg, '\n')` in `dotenv`'s own source) —
 * so a value containing a real `\r` byte, in ANY quote form, can never read
 * back exactly: refused outright, not a quoting problem at all.
 *
 * Otherwise picks the first wrapper the value doesn't defeat, in order of
 * "least escaping-shaped risk":
 *   1. single quotes — safe for anything, PROVIDED the value has no `'`.
 *      `dotenv` never interprets escapes inside a single-quoted value (not
 *      even `\n`), so every other byte — real newlines, `"`, `` ` ``,
 *      `#`, `$`, backslashes — survives verbatim.
 *   2. backticks — identical safety to single quotes, for a value that has
 *      a `'` but no `` ` ``.
 *   3. double quotes — for a value with both `'` and `` ` `` but no `"`.
 *      UNLIKE the other two, `dotenv.parse` decodes a double-quoted value's
 *      literal `\n` AND literal `\r` (backslash + the letter n or r — two
 *      ordinary characters, NOT the real control bytes the earlier `\r`
 *      check above is about) into real newline/CR control characters — so
 *      this wrapper is only safe when the value contains NEITHER two-
 *      character sequence. A REAL embedded newline byte is fine either way
 *      (it is not what that decode step matches); a real embedded `\r`
 *      byte was already refused above, but the literal two-character
 *      `\`+`r` sequence is a completely different, still-live risk this
 *      branch must guard on its own.
 *   4. refuse — a value containing all three quote characters (or `'`+`` ` ``
 *      plus a `"` or a literal `\n`/`\r` sequence) cannot be represented
 *      losslessly by any of `dotenv`'s three quote forms: whichever one
 *      would be chosen to survive matching still needs to escape ITS OWN
 *      quote character inside the value, and `dotenv.parse` never
 *      un-escapes that back — the escaping backslash would land in the
 *      read-back value, corrupting it. `null` rather than written lossy.
 */
export function quoteDotenvValue(value: string): string | null {
  if (value.includes('\r')) return null;
  if (isBareSafeValue(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('`')) return `\`${value}\``;
  // Both literal two-character sequences `dotenv.parse` decodes inside a
  // double-quoted value — NOT the real control bytes (`\r` is refused
  // above; a real embedded `\n` is fine and not what this matches).
  const hasEscapeSequence = value.includes('\\n') || value.includes('\\r');
  if (!value.includes('"') && !hasEscapeSequence) return `"${value}"`;
  return null;
}

/**
 * Mirrors `dotenv` 16.x's own `LINE` regex verbatim (see
 * `node_modules/dotenv/lib/main.js`) — used ONLY to find each outside
 * entry's NAME and physical-line SPAN (including a multi-line quoted
 * value's continuation lines), never to extract/decode its value (reading
 * a value back for verification stays `dotenv.parse` itself, via
 * `mismatchedDeliveredValues`). Kept as a local literal copy rather than a
 * dependency on `dotenv`'s internals (which the package does not export)
 * — this is the only way to know which physical lines one entry spans.
 */
const DOTENV_LINE_SOURCE =
  "(?:^|^)\\s*(?:export\\s+)?([\\w.-]+)(?:\\s*=\\s*?|:\\s+?)(\\s*'(?:\\\\'|[^'])*'|\\s*\"(?:\\\\\"|[^\"])*\"|\\s*`(?:\\\\`|[^`])*`|[^#\\r\\n]+)?\\s*(?:#.*)?(?:$|$)";

interface OutsideEntrySpan {
  readonly name: string;
  /** Index into the physical-line array this span was found in (0-based, inclusive). */
  readonly lineStart: number;
  readonly lineEnd: number;
}

/** Cumulative start offset of each line, as if every `RawLine.content` were joined with a single `\n` — mirrors `dotenv`'s own CRLF→LF normalization for matching purposes only (never for reconstruction). */
function lineStartOffsets(contents: readonly string[]): readonly number[] {
  return contents.reduce<{ offsets: readonly number[]; acc: number }>(
    (state, c) => ({ offsets: [...state.offsets, state.acc], acc: state.acc + c.length + 1 }),
    { offsets: [], acc: 0 },
  ).offsets;
}

/** The largest index `i` with `offsets[i] <= pos` — which physical line a normalized-text offset falls in. */
function lineIndexForOffset(offsets: readonly number[], pos: number): number {
  return offsets.reduce((best, start, i) => (start <= pos ? i : best), 0);
}

/**
 * Every KEY=value entry findable in `lines`, with the physical-line span it
 * occupies.
 *
 * Uses the regex's `d` (hasIndices) flag to read each CAPTURE GROUP's own
 * offsets, rather than the whole match's `m.index`/`m[0].length` — the
 * pattern's leading `\s*` (before the KEY) and trailing `\s*` (after the
 * value, before an optional comment) are DELIBERATELY lax to mirror
 * `dotenv`'s own matching, which means the FULL match can extend across a
 * blank line or trailing whitespace that has nothing to do with this
 * entry's own content. Anchoring the span to the KEY group's start and the
 * value group's end (falling back to the KEY group's own end when there is
 * no value at all, e.g. a bare `KEY=`) keeps a blank/comment line that
 * merely precedes or follows an entry from being misattributed to it.
 */
function findEntrySpans(lines: readonly RawLine[]): readonly OutsideEntrySpan[] {
  const contents = lines.map((l) => l.content);
  const normalized = contents.join('\n');
  const offsets = lineStartOffsets(contents);
  const re = new RegExp(DOTENV_LINE_SOURCE, 'gmd');
  return Array.from(normalized.matchAll(re))
    .filter((m) => m[0].length > 0 && typeof m.index === 'number')
    .map((m) => {
      const indices = (m as RegExpMatchArray & { indices?: Array<[number, number] | undefined> }).indices;
      const keyRange = indices?.[1];
      const valueRange = indices?.[2];
      const start = keyRange ? keyRange[0] : (m.index as number);
      const end = (valueRange ?? keyRange ?? [start, start + m[0].length])[1] - 1;
      return { name: m[1], lineStart: lineIndexForOffset(offsets, start), lineEnd: lineIndexForOffset(offsets, Math.max(start, end)) };
    });
}

function markLine(content: string): string {
  return content.startsWith(CAPY_OFF_MARKER) ? content : CAPY_OFF_MARKER + content;
}

function unmarkLine(content: string): string {
  return content.startsWith(CAPY_OFF_MARKER) ? content.slice(CAPY_OFF_MARKER.length) : content;
}

/**
 * Whether `env` has ANY line carrying Capy's `CAPY_OFF_MARKER` prefix —
 * regardless of whether a managed block is present. Exists for `onRemove`:
 * a managed block being GONE (`splitManagedBlock`'s `hadBlock: false` —
 * e.g. someone deleted just the block by hand in the platform's dashboard,
 * leaving the commented lines behind, since a `# capy:off ` line is an
 * ordinary comment to the platform and never gets cleaned up on its own) must
 * not be reported as "nothing to remove" when stray marked lines are still
 * sitting there — those still need un-commenting to restore the env.
 */
export function hasCommentedLines(env: string | null): boolean {
  return (env ?? '').split(/\r?\n/).some((line) => line.startsWith(CAPY_OFF_MARKER));
}

/** `a..b` inclusive, as a plain array — small env files only, no need for anything cleverer. */
function inclusiveRange(a: number, b: number): readonly number[] {
  return Array.from({ length: b - a + 1 }, (_, k) => a + k);
}

/**
 * Comment out (or un-comment) lines OUTSIDE Capy's managed block so at most
 * ONE definition of any delivered name is ever active — the byte-exact,
 * reversible half of CAP-682's plaintext delivery.
 *
 * For every KEY=value entry `findEntrySpans` can find in `text` (scanned
 * against a MARKER-STRIPPED reading of every line, so this is correct
 * however the line is marked right now):
 *   - `deliveredNames` has the entry's name → every physical line of its
 *     span ends up marked (an already-marked line is left alone —
 *     `markLine` is idempotent, never double-prefixes).
 *   - it does not → every physical line of its span ends up UNmarked.
 *
 * A line that is not part of any detected entry (blank, or a real comment)
 * is returned byte-identical, including its own original line ending. Idempotent and
 * order-independent: calling this again with the SAME `deliveredNames`
 * changes nothing; calling it with a DIFFERENT set converges directly to
 * the new state without needing to know what the previous call did.
 */
export function syncCommentedLines(text: string, deliveredNames: ReadonlySet<string>): string {
  const rawLines = splitPreservingEol(text);
  const demarkedForScanning = rawLines.map((l) => ({ ...l, content: unmarkLine(l.content) }));
  const spans = findEntrySpans(demarkedForScanning);
  const lineDecision = spans.reduce<ReadonlyMap<number, 'mark' | 'unmark'>>((acc, span) => {
    const decision: 'mark' | 'unmark' = deliveredNames.has(span.name) ? 'mark' : 'unmark';
    const entries = inclusiveRange(span.lineStart, span.lineEnd).map((i) => [i, decision] as const);
    return new Map([...acc, ...entries]);
  }, new Map());
  return rawLines
    .map((l, i) => {
      const decision = lineDecision.get(i);
      const content = decision === 'mark' ? markLine(l.content) : decision === 'unmark' ? unmarkLine(l.content) : l.content;
      return content + l.eol;
    })
    .join('');
}


/** One entry of the existing Capy block, with the physical lines it occupies. */
interface BlockEntry {
  readonly name: string;
  /** The entry's raw lines, byte for byte, each with its own line ending. */
  readonly raw: string;
}

/**
 * The entries of the Capy block `split` found in `env` (a multi-line quoted value is one entry). Comments and
 * blank lines inside the block are not entries. No block: none.
 */
function blockEntriesOf(env: string | null, split: EnvSplit): readonly BlockEntry[] {
  if (!split.hadBlock) return [];
  const text = env ?? '';
  const block = text.slice(split.before.length, text.length - split.after.length);
  const inner = splitPreservingEol(block).slice(1, -1);
  return findEntrySpans(inner).map((span) => ({
    name: span.name,
    raw: inner
      .slice(span.lineStart, span.lineEnd + 1)
      .map((l) => l.content + l.eol)
      .join(''),
  }));
}

/** What `mergeValueLines` may be asked beyond delivering lines. */
export interface ManagedMergeOptions {
  /**
   * Names, other than the delivered ones, whose lines in the Capy block stay exactly as they are (byte for byte,
   * in place) instead of being dropped, and whose commented-out outside lines stay commented. Absent: the block
   * holds exactly the delivered lines (the delivery of a whole target). CAP-717 uses it for a variable skipped
   * because the platform's value was kept (`remote`), and for a batch deploy that sends only the picked names.
   */
  readonly keep?: (name: string) => boolean;
}

/** One delivered variable, already rendered as the `KEY=value` line to write. */
export interface ValueLine {
  readonly name: string;
  readonly line: string;
}

/**
 * The Capy block when some of its existing lines are kept: the existing entries in their order (a delivered one
 * rewritten where it stands, a kept one byte for byte, any other dropped), then the delivered names that were
 * not in the block.
 */
function retainingBlock(existing: readonly BlockEntry[], lines: readonly ValueLine[], keep: (name: string) => boolean, eol: '\n' | '\r\n'): string {
  const lineOf = Object.fromEntries(lines.map((l) => [l.name, l.line] as const));
  const delivered = (name: string): boolean => Object.hasOwn(lineOf, name);
  const inPlace = existing.flatMap((e, i) => {
    if (delivered(e.name)) return existing.findIndex((x) => x.name === e.name) === i ? [lineOf[e.name] + eol] : [];
    return keep(e.name) ? [e.raw] : [];
  });
  const appended = lines.filter((l) => !existing.some((e) => e.name === l.name)).map((l) => l.line + eol);
  return [MANAGED_BEGIN + eol, ...inPlace, ...appended, MANAGED_END].join('');
}

/**
 * The whole variables text with Capy's lines in it: comments out every
 * pre-existing active line outside the block for a delivered name (see
 * `syncCommentedLines`), un-comments a previously-marked line for a name no
 * longer delivered, and replaces (or first-writes) the managed block with
 * one line per delivered var. A replace reuses the block's own line ending,
 * so a redeploy's block framing never drifts.
 *
 * `options.keep` names entries of the existing block that are carried over untouched (see
 * `ManagedMergeOptions`): a delivered name that already has a line is rewritten in place, a new one is
 * appended, a kept one is left exactly as it is, any other is dropped.
 *
 * `null` when someone edited the markers, so nothing may be written.
 */
export function mergeValueLines(env: string | null, lines: readonly ValueLine[], options: ManagedMergeOptions = {}): string | null {
  const split = splitManagedBlock(env);
  if ('code' in split) return null;
  const keep = options.keep;
  const existing = keep === undefined ? [] : blockEntriesOf(env, split);
  const valueNames = new Set(lines.map((l) => l.name));
  const keptNames = keep === undefined ? [] : existing.filter((e) => !valueNames.has(e.name) && keep(e.name)).map((e) => e.name);
  const deliveredNames = new Set([...valueNames, ...keptNames]);
  const nextBefore = syncCommentedLines(split.before, deliveredNames);
  const nextAfter = syncCommentedLines(split.after, deliveredNames);
  const eol = split.hadBlock ? (split.blockEol ?? '\n') : dominantEol(nextBefore);
  const block =
    keep === undefined ? [MANAGED_BEGIN, ...lines.map((l) => l.line), MANAGED_END].join(eol) : retainingBlock(existing, lines, keep, eol);
  const separator = split.hadBlock || nextBefore.length === 0 ? '' : eol;
  return nextBefore + separator + block + nextAfter;
}

/**
 * The exact revert of `mergeValueLines`: removes the managed block
 * and the separator its first write added AND un-comments every line
 * Capy marked outside it — `deliveredNames` is always empty here, so every
 * currently-marked entry, for whichever names, comes back active. Byte-exact
 * restore of the original env, byte for byte.
 */
export function removeManagedValuesBlock(env: string | null): { ok: true; env: string } | { ok: false } {
  const split = splitManagedBlock(env);
  if ('code' in split) return { ok: false };
  const uncommentedBefore = syncCommentedLines(split.before, new Set());
  const uncommentedAfter = syncCommentedLines(split.after, new Set());
  const text = split.hadBlock
    ? uncommentedBefore.replace(/\r?\n$/, '') + uncommentedAfter
    : uncommentedBefore + uncommentedAfter;
  return { ok: true, env: text };
}

/**
 * Read-back verification (CAP-682): every delivered name that
 * `dotenv.parse(env)` does NOT resolve to Capy's own value — because the
 * write didn't land, a concurrent edit raced it, or (defensively) the
 * comment/uncomment logic above has a gap somewhere. Empty means every
 * delivered value round-trips exactly. Never logs `env` or any value —
 * callers name ONLY the returned variable names.
 */
export function mismatchedDeliveredValues(
  env: string,
  values: ReadonlyArray<{ name: string; value: string }>,
): readonly string[] {
  const parsed = parseDotenv(env);
  return values.filter((v) => parsed[v.name] !== v.value).map((v) => v.name);
}

// ── Target conflicts (CAP-717) ──────────────────────────────────────────────

/** A delivered name whose live value on the platform was changed outside Capy. Fingerprints only. */
export interface LiveConflict {
  readonly name: string;
  /** What Capy last delivered (`undefined` on a first delivery). */
  readonly pinned: string | undefined;
  /** What Capy is about to deliver (`local`). */
  readonly local: string;
  /** What the service would see now (`remote`). */
  readonly remote: string;
}

/**
 * The delivered names whose live value on the platform was changed outside Capy. For each name:
 *   - remote = the value the service would read: `dotenv.parse` of the WHOLE current env (inside Capy's block,
 *     or an active line outside it), the same parse `mismatchedDeliveredValues` verifies a write with;
 *   - pinned = the `deployed_value_hash` Capy recorded when it last delivered the name here (absent on a first delivery);
 *   - local = the value about to be delivered.
 * A conflict is a live value that exists and differs from BOTH pinned and local. A name the service does not
 * have, one already at Capy's value, and one still at what Capy last put there are not conflicts. Pure; never
 * returns or logs a value.
 */
export function liveConflicts(
  env: string | null,
  values: ReadonlyArray<{ name: string; value: string }>,
  pinned: Readonly<Record<string, string>>,
): readonly LiveConflict[] {
  const live = parseDotenv(env ?? '');
  return values.flatMap(({ name, value }) => {
    if (!Object.hasOwn(live, name)) return [];
    const remote = hashValue(live[name]);
    const local = hashValue(value);
    return remote === local || remote === pinned[name] ? [] : [{ name, pinned: pinned[name], local, remote }];
  });
}

/** How a delivery treats its target conflicts: what was already decided, and what Capy last delivered. */
export interface TargetCheck {
  /** `deployed_value_hash` by name for this target. */
  readonly pinned: Readonly<Record<string, string>>;
  /**
   * Answers already given, by bare NAME, each bound to the `local` / `remote` fingerprints it was made against:
   * an answer applies only to that exact state. If the service's value (or the value being delivered) is no longer
   * the one the caller saw, the answer does not count and the row is open again.
   */
  readonly resolutions: SeenResolutions;
}

export type TargetPlan =
  | {
      readonly kind: 'clear';
      /** The values to write: all of them minus the names kept as `remote`. */
      readonly deliver: ReadonlyArray<{ name: string; value: string }>;
      /** Names whose platform value is kept (`remote`): not written, not recorded. */
      readonly skipped: readonly string[];
      /** Every conflict found, decided or not (for the command layer's id). */
      readonly found: readonly LiveConflict[];
    }
  | { readonly kind: 'conflict'; readonly found: readonly LiveConflict[]; readonly open: readonly LiveConflict[] };

/** `liveConflicts` and the decisions applied: either a clear write plan, or the conflicts that still need an answer. */
export function planTargetDelivery(
  env: string | null,
  values: ReadonlyArray<{ name: string; value: string }>,
  check: TargetCheck | undefined,
): TargetPlan {
  if (check === undefined) return { kind: 'clear', deliver: values, skipped: [], found: [] };
  const found = liveConflicts(env, values, check.pinned);
  const choiceFor = (c: LiveConflict): TargetResolution | undefined => {
    const seen = check.resolutions[c.name];
    return seen !== undefined && seen.remote === c.remote && seen.local === c.local ? seen.choice : undefined;
  };
  const open = found.filter((c) => choiceFor(c) === undefined);
  if (open.length > 0) return { kind: 'conflict', found, open };
  const skipped = found.filter((c) => choiceFor(c) === 'remote').map((c) => c.name);
  return { kind: 'clear', deliver: values.filter((v) => !skipped.includes(v.name)), skipped, found };
}

/** The protocol's rows for `found` on `target`. */
export const targetConflictsOf = (target: string, found: readonly LiveConflict[]): readonly TargetConflict[] =>
  found.map((c) => ({ name: c.name, target, pinned: c.pinned ?? null, local: c.local, remote: c.remote }));
