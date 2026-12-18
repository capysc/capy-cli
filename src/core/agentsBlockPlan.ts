/**
 * Pure text-manipulation core for `capy agents` (CAP-681) — inserting,
 * updating, and removing the "how an AI coding agent uses Capy" block in
 * AGENTS.md / CLAUDE.md.
 *
 * Every function here takes a file's content as a string and returns a new
 * string (or a refusal) — no filesystem I/O, so the tricky part (idempotent
 * marker replace, byte-exact preservation of everything outside the markers,
 * CRLF vs LF, no-trailing-newline files, exact append<->remove round trip) is
 * unit-testable without touching disk. `src/commands/agentsCommand.ts` does
 * the reading/writing/prompting around this.
 */
import { ERROR_CODES } from '../types/index';
import { ASK_RULES_TEXT } from '../ui/elicitation';
import { SETUP_COPY } from './setupCopy';
import { PAIRING_QR_IMAGE_RULE, PAIR_END_TURN_RULE, PAIR_LINK_TEXT_RULE, PAIR_QR_TEXT_RULE, PAIR_RENEWAL_CAP_RULE, PAIR_REPLY_RULE, SIGN_IN_OR_PAIR_RULE } from '../ui/pairingPresentation';

export const AGENTS_BLOCK_BEGIN = '<!-- capy:agents:begin -->';
export const AGENTS_BLOCK_END = '<!-- capy:agents:end -->';

// Verbatim block content (COPY-FLAG — Vince approves the wording in PR). Kept
// as an LF-joined template; `blockForNewline` adapts it to the target file's
// own line-ending convention.
export const AGENTS_BLOCK = [
  AGENTS_BLOCK_BEGIN,
  '## Secrets (Capy)',
  "This repo's secrets are managed by Capy.",
  '- Run `capy help --json` for every command, its options, and its error codes.',
  '- Always pass `--json` and branch on the `code` field, never on message text.',
  '- Decide only from authoritative state: a structured result field (`code`, `state`, `unanswered`), keep.lock or .capy/deploy.json. Never read back, parse or decide from display output (`summary_display`, labels, file names, messages), and never write keep.lock or deploy.json from it.', // COPY-FLAG (CAP-981)
  '- A result can succeed and still report a step that did not happen: an object in it with `"ok": false`, a `code`, a `message` and a `next_command` (such as `services_recorded`, `keep_not_told`, `scan_incomplete` or `scripts_not_wired`). Tell the human its `message`, then run its `next_command` when it has one. Never treat it as done.', // COPY-FLAG (CAP-980)
  `- ${SIGN_IN_OR_PAIR_RULE}`, // CAP-1039
  `- If an elicitation has \`kind\` \`"link"\` and a pairing \`code\` (PAIR_APPROVAL_PENDING, PAIR_LINK_RENEWED, PAIR_STILL_WAITING; not a Keep conversation link, whose \`purpose\` is \`"conversation"\`), show the human its \`url\`, \`code\`, \`fingerprint\` and \`expires_at\`, and its QR. ${PAIR_LINK_TEXT_RULE} ${PAIRING_QR_IMAGE_RULE} ${PAIR_QR_TEXT_RULE} Never use an external QR service. ${PAIR_END_TURN_RULE} ${PAIR_REPLY_RULE} ${PAIR_RENEWAL_CAP_RULE} After the human approves, the wait exits 3 with \`PAIR_CODE_REQUIRED\`: ask the human for the code Keep shows them and run the form's \`answer.rerun\` with it (\`capy --remote --wait --code <code> --json\` for a sign-in or \`capy pair --wait --code <code> --json\` for a pairing, whichever started it; for \`capy setup\`, its \`answer.wait\` with \`--code <code>\`); a wrong code returns \`PAIR_CODE_MISMATCH\` with the form again. Never fill in the code yourself: only the person who approved can see it, which is what stops a phished approval.`, // COPY-FLAG (CAP-987)
  '- When a link elicitation has `opens_in_keep: true`, Keep is opening it by itself in the tab where the human approved pairing: still show the link as usual, say Keep should open it by itself, and run `answer.wait` at once.', // COPY-FLAG
  `- ${SETUP_COPY.run.agentsLine}`, // COPY-FLAG (CAP-960)
  '- To refresh what this project has hooked up, run `capy summary --json` and follow its `discover.instructions`: discovery is yours, and its `suggestions` are only a starting point.', // COPY-FLAG (CAP-971)
  '- To send a secret to GitHub or any other platform, run `capy deploy --json`. If no deploy target is set up, ask the human whether to set one up, and do not set one up yourself. Never push the value any other way, such as `gh secret set` or `vercel env add`. Never add `--yes` on your own.', // COPY-FLAG
  '- For connector work, start with each selected codebase. Check the paired folder, framework, runtime, variables and client/server boundaries. When `capy connector --help` lists `guide`, run `capy connector guide --json` and `capy kb SERVICE --json`. When available, run `capy connector routes SERVICE --json`. For each operation check API, then CLI, then browser. Prefer remote device grant authorization (DGA) for sign-in. Never use localhost callbacks or tunnels. If auth is unreachable, offer the dashboard through Keep. Stop on denial, scope mismatch or uncertain writes. Verify permissions and explain skipped routes. Use Brain as a starting point and verify missing facts with official sources. Keep project bindings private. A passing offline test grants no access. Use only reviewed built-ins for live reads.',
  '- For Resend server code, check `capy kb resend --json` and the installed built-ins. Use `capy add RESEND_API_KEY EMAIL_FROM_ADDRESS --from resend --json` for missing fields only, or `capy edit NAME --from resend --json` for one existing field. Relay the complete private Keep link and wait. Verify the sending domain in Resend. Stop for missing DNS or a missing saved key. DNS changes, new credentials and test sends each need separate approval. Never ask for a token in chat.',
  '- For Supabase, infer the project URL and publishable key names from the code and confirm missing intent, never ask for values. Check `capy kb supabase --json` and whether `capy add --help` offers `--from`. If supported, use `capy add PUBLIC_SUPABASE_URL PUBLIC_SUPABASE_PUBLISHABLE_KEY --from supabase --json` with the actual names, or `capy edit NAME --from supabase --json` for an existing binding. Relay the complete CONVERSATION_OPEN URL from stderr immediately, including its `#k=` fragment, and wait for the same process. If Keep reports an incomplete link, open the original URL directly in the signed-in browser. The conversations list cannot start this request. Never move the fragment into the query string or start a duplicate transfer. When Supabase CLI is missing, still run the same command. Keep offers a verified install or manual dashboard entry after connector verification. Leave that choice to the human and never collect keys in chat. If Supabase does not list the saved project, let the human switch accounts in Keep. Preserve the original project reference and never substitute another project. Never mint or rotate a key for retrieval.',
  '- To add a secret, run `capy add NAME --json`. To change one, run `capy edit NAME --json`. Pipe the value in on stdin from the file or command that holds it, and never read it into your context.', // COPY-FLAG
  '- When the result lists `create_pr` in `unanswered`, ask the human whether to open the keep.lock PR, and say why. Folder-only setup finishes the save without a PR question. `keep.lock` is the committed file that pins which version of each secret this branch uses. Until the change is merged, the repo still points at the old version, and a CI deploy that runs when `keep.lock` changes does not run. Never pass `--pr`, `--no-pr` or `--yes` before the human has answered.', // COPY-FLAG
  '- Before a command that writes, run `capy info --json` and check its `org`, `project` and `branch`. If they are not the ones the human means, stop and ask.', // COPY-FLAG
  '- Your commands never open a browser: a sign-in always comes back as a link for the human. If a browser opens anyway, stop and tell the human. Never complete a sign-in yourself.', // COPY-FLAG
  '- To find where a secret lives, run `capy secrets --json --name NAME`. It lists locations in the signed-in organization only, and never shows a value.', // COPY-FLAG
  '- Use `capy secrets --json --project-id <id>` when the project is known (from `capy info --json` or an earlier result). Use `--project <name>` to look a project up by name, and expect several matches: then ask the human which project, or use each match\'s `project_id`.', // COPY-FLAG
  '- Commands that write run bare `capy` first. If your folder and Capy differ they write nothing and exit 3 with `SECRETS_CONFLICT`, a `conflict_id`, and the differing names (fingerprints, never values).', // COPY-FLAG
  '- Show the human each name and the choices offered for that row. In folder-only setup the choices are local and remote. Selecting the side marked absent removes the name. A Git-shared folder can also offer pinned and delete. Never answer for the human. Then rerun the same command with `--resolve NAME=<choice>` for every name (`NAME@TARGET=local|remote` for a platform row) and `--conflict <conflict_id>`.', // COPY-FLAG
  '- `SECRETS_CONFLICT_STALE` means Capy moved since: show the fresh rows and ask again.', // COPY-FLAG
  '- If a JSON result has an `elicitation`, write its `display` table in your reply exactly as given (never shorten or reorder it, never put it inside the question). Then ask its short `question` as an elicitation with your question tool: one question per field, every field of the form together in one go (never one, then the next), using the field\'s own `question` followed by its `description` when it has them, and offering its `options` (or its `default`) as the choices. ' + ASK_RULES_TEXT + ' Without a question tool, end your reply with the `question` and wait for the human to answer in chat. When the elicitation has `instructions`, follow them; its `next` lists what is still to come, so carry on without asking whether to go on. Then run the elicitation\'s answer command at once with what the human chose. Never answer it yourself and never add `--yes` on your own.', // COPY-FLAG
  '- Only when the human asks to create a project, run `capy project create --json`, adding the name, `--branch <branch>` and `--protected yes|no` only if the human already gave them. It creates nothing until it has all three and returns an `elicitation` asking for the rest: that is how you ask the human, so do not ask your own question first.', // COPY-FLAG
  '- Only when the human asks to delete a project, run `capy project delete <name> --json` with the name they gave and without `--yes`, even if this folder\'s project is deleted or is a different one: it looks the name up in the organization, not in this folder. It changes nothing and returns an `elicitation`: that is how you ask the human, so do not ask your own question first. Only an org owner or admin can delete or restore a project.', // COPY-FLAG
  '- `PROJECT_DELETED`, or `project.state` `"deleted"` in `capy info --json`, means an org owner or admin deleted this folder\'s project. Stop and tell the human. An org owner or admin can restore it with `capy project restore <project_id>` (the id is in `keep.lock`). Never create a new project and never edit `keep.lock`. This is about this folder only: it never stops a delete or restore the human asked for by name.', // COPY-FLAG
  "- Only when the human asks to rename a project, run `capy projects rename <new-name> --json` in the project's folder, or add `--project-id <id>` to run it anywhere. Only an org owner or admin can rename a project.", // COPY-FLAG
  '- Only when the human asks to delete a Capy branch, run `capy branch -D <name> --json` without `--yes`. It deletes nothing and returns an `elicitation`: that is how you ask the human, so do not ask your own question first.', // COPY-FLAG
  "- In a folder that has `keep.lock` and no `.env` (a fresh clone or worktree), run `capy checkout <branch> --json` with the branch the human names. It writes that branch's `.env`.", // COPY-FLAG
  '- `capy users`, `capy projects`, `capy secrets` and `capy invite` need no project folder. `ORG_SELECTION_REQUIRED` means the account is in several organizations and the folder names none: it returns an `elicitation` asking which, so ask the human and never pick one yourself.', // COPY-FLAG
  '- Never print, log, or commit secret values.',
  '- To set a value, pipe it from the command that produces it: `<cmd> | capy edit NAME --json`. Never put a value in a command argument, an `echo`, or a heredoc — it would land in your context and the shell history.',
  AGENTS_BLOCK_END,
].join('\n');

export type Newline = '\r\n' | '\n';

/**
 * True majority vote between CRLF lines and lone-LF lines (a `\n` that isn't
 * part of a `\r\n`) — not "any `\r\n` present", which would call a file with
 * one stray CRLF pasted into an otherwise-LF file "CRLF". Ties (including no
 * newlines at all) default to LF.
 */
export function detectNewline(content: string): Newline {
  const crlfCount = (content.match(/\r\n/g) ?? []).length;
  const totalLfCount = (content.match(/\n/g) ?? []).length; // includes the \n half of every \r\n
  const loneLfCount = totalLfCount - crlfCount;
  return crlfCount > loneLfCount ? '\r\n' : '\n';
}

/** The canonical block, re-joined with the target file's own newline convention. */
export function blockForNewline(newline: Newline): string {
  return newline === '\n' ? AGENTS_BLOCK : AGENTS_BLOCK.split('\n').join(newline);
}

/** Every (non-overlapping) index at which `needle` occurs in `haystack`, recursively — no mutable accumulator. */
function allIndicesOf(haystack: string, needle: string, from = 0): number[] {
  const idx = haystack.indexOf(needle, from);
  if (idx === -1) return [];
  return [idx, ...allIndicesOf(haystack, needle, idx + needle.length)];
}

// ---------------------------------------------------------------------------
// Fenced code blocks: a marker string shown as a *documentation example*
// inside a ``` or ~~~ fence (both are valid CommonMark fence markers; e.g.
// someone's README explaining what this block looks like) must never be
// mistaken for a real, live marker pair. This is a line-based fence scanner
// (any line whose trimmed text starts with ``` or ~~~ toggles
// fenced/unfenced), not a full CommonMark parser — good enough to keep
// example text inert without trying to parse arbitrary Markdown.
// ---------------------------------------------------------------------------

function isFenceLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('```') || trimmed.startsWith('~~~');
}

/** Start offset (into `content`) of every line, given `content.split('\n')`. */
function lineStartOffsets(lines: readonly string[]): number[] {
  return lines.reduce<number[]>((offsets, _line, i) => {
    if (i === 0) return [0];
    const previousStart = offsets[i - 1];
    const previousLine = lines[i - 1];
    return [...offsets, previousStart + previousLine.length + 1]; // +1 for the '\n' the split consumed
  }, []);
}

/** Pairs up consecutive fence-line indices — (open, close), (open, close), ... — an unterminated trailing fence closes at `lastLineIndex` (EOF). */
function pairFenceLines(fenceLineIndices: readonly number[], lastLineIndex: number): Array<readonly [number, number]> {
  const { pairs, pending } = fenceLineIndices.reduce<{
    pairs: Array<readonly [number, number]>;
    pending: number | null;
  }>(
    (acc, lineIndex) =>
      acc.pending === null
        ? { pairs: acc.pairs, pending: lineIndex }
        : { pairs: [...acc.pairs, [acc.pending, lineIndex] as const], pending: null },
    { pairs: [], pending: null },
  );
  return pending === null ? pairs : [...pairs, [pending, lastLineIndex] as const];
}

/** [start, end) byte ranges covering every fenced code block in `content`. */
function fencedCodeBlockRanges(content: string): Array<readonly [number, number]> {
  const lines = content.split('\n');
  const starts = lineStartOffsets(lines);
  const fenceLineIndices = lines
    .map((line, i) => (isFenceLine(line) ? i : -1))
    .filter((i) => i !== -1);
  const pairs = pairFenceLines(fenceLineIndices, lines.length - 1);

  return pairs.map(([openLine, closeLine]) => [starts[openLine], starts[closeLine] + lines[closeLine].length] as const);
}

function isInsideAnyRange(index: number, ranges: Array<readonly [number, number]>): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

export type MarkerState =
  | { kind: 'absent' }
  | { kind: 'present'; beginIndex: number; endIndex: number }
  | { kind: 'malformed' };

/**
 * Classifies a file's marker pair: exactly one BEGIN and one END, END after
 * BEGIN, is the only shape the idempotent replace can safely act on. Zero of
 * both means "not set up yet". Anything else (one without the other,
 * duplicates, END before BEGIN) is hand-edited into a state we refuse to
 * guess at. Occurrences inside fenced code blocks (documentation examples)
 * are never counted as real markers.
 */
export function classifyMarkers(content: string): MarkerState {
  const fenced = fencedCodeBlockRanges(content);
  const beginIndices = allIndicesOf(content, AGENTS_BLOCK_BEGIN).filter((i) => !isInsideAnyRange(i, fenced));
  const endIndices = allIndicesOf(content, AGENTS_BLOCK_END).filter((i) => !isInsideAnyRange(i, fenced));

  if (beginIndices.length === 0 && endIndices.length === 0) return { kind: 'absent' };
  if (beginIndices.length !== 1 || endIndices.length !== 1) return { kind: 'malformed' };

  const [beginIndex] = beginIndices;
  const [endIndex] = endIndices;
  if (endIndex < beginIndex) return { kind: 'malformed' };
  return { kind: 'present', beginIndex, endIndex };
}

// ---------------------------------------------------------------------------
// Insertion / removal, designed as an EXACT inverse pair.
//
// `appendBlock` always adds a *fixed*, existing-content-independent amount of
// whitespace: two newlines before the block (none at all when `existing` is
// empty — there is nothing to separate from), one newline after it. Fixed
// (not "one newline if existing already ends with one, else two") is the
// whole point: if the separator's length depended on what `existing` already
// ended with, a `before` string like "abc\n\n" would be genuinely ambiguous
// on the way back — it's what you get from `existing = "abc\n"` (add 1) AND
// from `existing = "abc"` (add 2), and remove has no way to tell which.  A
// constant-length separator has no such ambiguity: remove always strips
// exactly that fixed budget (capped at what's actually there), so
// `removeAgentsBlock(appendBlock(x)) === x` for every `x`, every newline
// style, with or without a trailing newline.
// ---------------------------------------------------------------------------

const LEADING_SEPARATOR_NEWLINES = 2;
const TRAILING_TERMINATOR_NEWLINES = 1;

function appendBlock(existing: string, newline: Newline): string {
  const block = blockForNewline(newline);
  if (existing.length === 0) return block + newline;
  const separator = newline.repeat(LEADING_SEPARATOR_NEWLINES);
  const terminator = newline.repeat(TRAILING_TERMINATOR_NEWLINES);
  return existing + separator + block + terminator;
}

/** Strips up to `maxCount` trailing occurrences of `newline` from the end of `text` — never more than are actually there. */
function stripTrailingNewlines(text: string, newline: Newline, maxCount: number): string {
  if (maxCount <= 0 || !text.endsWith(newline)) return text;
  return stripTrailingNewlines(text.slice(0, -newline.length), newline, maxCount - 1);
}

/** Strips up to `maxCount` leading occurrences of `newline` from the start of `text` — never more than are actually there. */
function stripLeadingNewlines(text: string, newline: Newline, maxCount: number): string {
  if (maxCount <= 0 || !text.startsWith(newline)) return text;
  return stripLeadingNewlines(text.slice(newline.length), newline, maxCount - 1);
}

export type UpsertAction = 'created' | 'updated' | 'unchanged';
export type UpsertResult =
  | { ok: true; action: UpsertAction; content: string }
  | { ok: false; code: string };

/**
 * `existing === null` means the file doesn't exist yet (action: "created").
 * Otherwise the block is inserted (no markers yet), replaced in place
 * (markers present, content differs), or left alone (markers present,
 * already correct) — every byte outside the marker span is preserved
 * exactly, by construction: it is only ever sliced, never reformatted.
 */
export function upsertAgentsBlock(existing: string | null): UpsertResult {
  if (existing === null) {
    return { ok: true, action: 'created', content: blockForNewline('\n') + '\n' };
  }

  const state = classifyMarkers(existing);
  if (state.kind === 'malformed') {
    return { ok: false, code: ERROR_CODES.AGENTS_BLOCK_MALFORMED };
  }

  const newline = detectNewline(existing);

  if (state.kind === 'absent') {
    return { ok: true, action: 'updated', content: appendBlock(existing, newline) };
  }

  const block = blockForNewline(newline);
  const before = existing.slice(0, state.beginIndex);
  const after = existing.slice(state.endIndex + AGENTS_BLOCK_END.length);
  const current = existing.slice(state.beginIndex, state.endIndex + AGENTS_BLOCK_END.length);

  if (current === block) {
    return { ok: true, action: 'unchanged', content: existing };
  }
  return { ok: true, action: 'updated', content: before + block + after };
}

export type RemoveAction = 'removed' | 'absent';
export type RemoveResult =
  | { ok: true; action: RemoveAction; content: string }
  | { ok: false; code: string };

/**
 * Deletes the marker span, plus whatever surrounding whitespace it's safe to
 * reclaim — which depends on whether anything follows the block:
 *
 * - Nothing follows it (the block is the last thing in the file, once its own
 *   mandatory one-newline terminator is accounted for): this is exactly the
 *   shape `appendBlock` produces, so this is its exact inverse —
 *   `removeAgentsBlock(appendBlock(x)) === x` — reclaiming up to the full
 *   fixed budget (2 newlines before, 1 after), capped at what's present.
 * - Something follows it (an interior block — hand-placed, produced by the
 *   in-place "updated" path, or simply appended-to by hand afterward):
 *   `before` is left COMPLETELY untouched — there is no reliable way to tell
 *   a deliberate blank line (or a fenced code block's own closing newline)
 *   from separator whitespace, so touching it at all risks corrupting real
 *   content (joining two lines together, or eating a fence's terminator).
 *   Only the ONE newline that is never "content" — the mandatory terminator
 *   ending the block's own last line, which has to exist for `after` to
 *   start its own line — is stripped, capped at 1.
 */
export function removeAgentsBlock(existing: string): RemoveResult {
  const state = classifyMarkers(existing);
  if (state.kind === 'malformed') {
    return { ok: false, code: ERROR_CODES.AGENTS_BLOCK_MALFORMED };
  }
  if (state.kind === 'absent') {
    return { ok: true, action: 'absent', content: existing };
  }
  const newline = detectNewline(existing);
  const rawBefore = existing.slice(0, state.beginIndex);
  const rawAfter = existing.slice(state.endIndex + AGENTS_BLOCK_END.length);

  const after = stripLeadingNewlines(rawAfter, newline, TRAILING_TERMINATOR_NEWLINES);
  const isAtFileEnd = after.length === 0;
  const before = isAtFileEnd ? stripTrailingNewlines(rawBefore, newline, LEADING_SEPARATOR_NEWLINES) : rawBefore;

  return { ok: true, action: 'removed', content: before + after };
}

/** True when the block (any newline style) is already present and current in `content`. */
export function hasCurrentBlock(content: string): boolean {
  const state = classifyMarkers(content);
  if (state.kind !== 'present') return false;
  const newline = detectNewline(content);
  const current = content.slice(state.beginIndex, state.endIndex + AGENTS_BLOCK_END.length);
  return current === blockForNewline(newline);
}
