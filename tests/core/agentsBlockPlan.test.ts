/**
 * Pure marker-text logic for `capy agents` (CAP-681). No filesystem here —
 * see tests/commands/agentsCommand.test.ts for the file-writing behavior
 * built on top of these functions.
 */
import { describe, test, expect } from 'bun:test';
import { ERROR_CODES } from '../../src/types/index';
import { ASK_RULES_TEXT } from '../../src/ui/elicitation';
import {
  AGENTS_BLOCK,
  AGENTS_BLOCK_BEGIN,
  AGENTS_BLOCK_END,
  blockForNewline,
  classifyMarkers,
  detectNewline,
  hasCurrentBlock,
  removeAgentsBlock,
  upsertAgentsBlock,
} from '../../src/core/agentsBlockPlan';

/** Unwraps an `{ok: true, ...}` result, failing the test with a readable message if it's a refusal. */
function unwrapOk<T extends { ok: boolean }>(result: T): Exclude<T, { ok: false }> {
  if (!result.ok) throw new Error(`expected ok:true, got refusal: ${JSON.stringify(result)}`);
  return result as Exclude<T, { ok: false }>;
}

describe('AGENTS_BLOCK', () => {
  test('is the exact verbatim block from the spec', () => {
    expect(AGENTS_BLOCK).toBe(
      [
        '<!-- capy:agents:begin -->',
        '## Secrets (Capy)',
        "This repo's secrets are managed by Capy.",
        '- Run `capy help --json` for every command, its options, and its error codes.',
        '- Always pass `--json` and branch on the `code` field, never on message text.',
        '- Decide only from authoritative state: a structured result field (`code`, `state`, `unanswered`), keep.lock or .capy/deploy.json. Never read back, parse or decide from display output (`summary_display`, labels, file names, messages), and never write keep.lock or deploy.json from it.',
        '- A result can succeed and still report a step that did not happen: an object in it with `"ok": false`, a `code`, a `message` and a `next_command` (such as `services_recorded`, `keep_not_told`, `scan_incomplete` or `scripts_not_wired`). Tell the human its `message`, then run its `next_command` when it has one. Never treat it as done.',
        '- You never run a sign-in command first. Reuse the current profile. A `--json` command that needs authentication starts a Keep request and returns PAIR_APPROVAL_PENDING (exit 3). With usable organization keys it renews the session ("keys": "not_sent"). Without keys it asks for pairing, which also signs in. Show the link, follow `answer.wait`, then run `rerun`. For ORG_KEYS_MISSING without a link, run `capy pair --title "<what you are doing and why>" --description "<what you will do once signed in>" --json` in your own words, without asking the human anything first and with no other flags. Keep shows this intent for approval. If the account already has keys here, pairing preserves them ("keys": "already_present").',
        '- If an elicitation has `kind` `"link"` and a pairing `code` (PAIR_APPROVAL_PENDING, PAIR_LINK_RENEWED, PAIR_STILL_WAITING; not a Keep conversation link, whose `purpose` is `"conversation"`), show the human its `url`, `code`, `fingerprint` and `expires_at`, and its QR. Every time you show a link (the first one and each PAIR_LINK_RENEWED), write the `url` as a clickable link, with the `code`, `fingerprint` and `expires_at`, as plain text in your reply. The QR is an addition, never the only way: not every agent or client can show images. Show the QR as an image the human can scan right in the conversation: if your client can show images or HTML widgets, show the PNG inline with `qr.image.data_uri` as the image source (a wait response has no data URI, so read `qr.image.file` and show it inline the same way). An attached file, a download link or a file path is not showing the QR. If you cannot show an image, put `qr.text` in a code block, but only if your client is a real terminal with a monospace grid and no extra line spacing; otherwise say plainly that the QR cannot be shown here. Never use an external QR service. Then ask the human to approve the link and paste back the 4-character one-time code Keep shows them, and end your turn: run no command, `answer.wait` included, until the human replies. A link that is only in your thinking or in a tool result never reaches them. When the human replies with the 4-character one-time code, not the 8-character code in the link, run `answer.wait` with `--code <code>`, even if the link has expired since. If they say stop, run `capy pair --cancel --json` (`capy --remote --cancel --json` for a sign-in link). When they reply with anything else (approved, done, the link expired), run `answer.wait` in the foreground. It can take up to 9 minutes, because it returns only when something changes, so give it a tool timeout of at least 10 minutes. It exits 3 with PAIR_CODE_REQUIRED once they have approved (ask them for the code), with PAIR_LINK_RENEWED and a new link if the old one expired, or with PAIR_STILL_WAITING if nothing changed. Show any link it returns the same way and end your turn again. The CLI renews a link at most 4 times; when the last one expires it exits 3 with PAIR_EXPIRED and a confirm: only then ask the human whether to start again, and run `answer.yes` if they say yes. Never start a new pairing or sign-in for an expired link any other way, and never fill in the one-time code yourself. After the human approves, the wait exits 3 with `PAIR_CODE_REQUIRED`: ask the human for the code Keep shows them and run the form\'s `answer.rerun` with it (`capy --remote --wait --code <code> --json` for a sign-in or `capy pair --wait --code <code> --json` for a pairing, whichever started it; for `capy setup`, its `answer.wait` with `--code <code>`); a wrong code returns `PAIR_CODE_MISMATCH` with the form again. Never fill in the code yourself: only the person who approved can see it, which is what stops a phished approval.',
        '- When a link elicitation has `opens_in_keep: true`, Keep is opening it by itself in the tab where the human approved pairing: still show the link as usual, say Keep should open it by itself, and run `answer.wait` at once.',
        '- To start the app, its tests or any command that reads the .env, use the package.json script when it already starts with `capy run`; otherwise run it as `capy run -- <command>` (for example `capy run -- npm run dev`, `capy run -- make dev`, `capy run -- python app.py`). Without it the app gets ciphertext. Never decrypt the .env any other way.',
        '- To refresh what this project has hooked up, run `capy summary --json` and follow its `discover.instructions`: discovery is yours, and its `suggestions` are only a starting point.',
        '- To send a secret to GitHub or any other platform, run `capy deploy --json`. If no deploy target is set up, ask the human whether to set one up, and do not set one up yourself. Never push the value any other way, such as `gh secret set` or `vercel env add`. Never add `--yes` on your own.',
        '- For connector work, start with each selected codebase. Check the paired folder, framework, runtime, variables and client/server boundaries. When `capy connector --help` lists `guide`, run `capy connector guide --json` and `capy kb SERVICE --json`. When available, run `capy connector routes SERVICE --json`. For each operation check API, then CLI, then browser. Prefer remote device grant authorization (DGA) for sign-in. Never use localhost callbacks or tunnels. If auth is unreachable, offer the dashboard through Keep. Stop on denial, scope mismatch or uncertain writes. Verify permissions and explain skipped routes. Use Brain as a starting point and verify missing facts with official sources. Keep project bindings private. A passing offline test grants no access. Use only reviewed built-ins for live reads.',
        '- For Resend server code, check `capy kb resend --json` and the installed built-ins. Use `capy add RESEND_API_KEY EMAIL_FROM_ADDRESS --from resend --json` for missing fields only, or `capy edit NAME --from resend --json` for one existing field. Relay the complete private Keep link and wait. Verify the sending domain in Resend. Stop for missing DNS or a missing saved key. DNS changes, new credentials and test sends each need separate approval. Never ask for a token in chat.',
        '- For Supabase, infer the project URL and publishable key names from the code and confirm missing intent, never ask for values. Check `capy kb supabase --json` and whether `capy add --help` offers `--from`. If supported, use `capy add PUBLIC_SUPABASE_URL PUBLIC_SUPABASE_PUBLISHABLE_KEY --from supabase --json` with the actual names, or `capy edit NAME --from supabase --json` for an existing binding. Relay the complete CONVERSATION_OPEN URL from stderr immediately, including its `#k=` fragment, and wait for the same process. If Keep reports an incomplete link, open the original URL directly in the signed-in browser. The conversations list cannot start this request. Never move the fragment into the query string or start a duplicate transfer. When Supabase CLI is missing, still run the same command. Keep offers a verified install or manual dashboard entry after connector verification. Leave that choice to the human and never collect keys in chat. If Supabase does not list the saved project, let the human switch accounts in Keep. Preserve the original project reference and never substitute another project. Never mint or rotate a key for retrieval.',
        '- To add a secret, run `capy add NAME --json`. To change one, run `capy edit NAME --json`. Pipe the value in on stdin from the file or command that holds it, and never read it into your context.',
        '- When the result lists `create_pr` in `unanswered`, ask the human whether to open the keep.lock PR, and say why. Folder-only setup finishes the save without a PR question. `keep.lock` is the committed file that pins which version of each secret this branch uses. Until the change is merged, the repo still points at the old version, and a CI deploy that runs when `keep.lock` changes does not run. Never pass `--pr`, `--no-pr` or `--yes` before the human has answered.',
        '- Before a command that writes, run `capy info --json` and check its `org`, `project` and `branch`. If they are not the ones the human means, stop and ask.',
        '- Your commands never open a browser: a sign-in always comes back as a link for the human. If a browser opens anyway, stop and tell the human. Never complete a sign-in yourself.',
        '- To find where a secret lives, run `capy secrets --json --name NAME`. It lists locations in the signed-in organization only, and never shows a value.',
        "- Use `capy secrets --json --project-id <id>` when the project is known (from `capy info --json` or an earlier result). Use `--project <name>` to look a project up by name, and expect several matches: then ask the human which project, or use each match's `project_id`.",
        '- Commands that write run bare `capy` first. If your folder and Capy differ they write nothing and exit 3 with `SECRETS_CONFLICT`, a `conflict_id`, and the differing names (fingerprints, never values).',
        '- Show the human each name and the choices offered for that row. In folder-only setup the choices are local and remote. Selecting the side marked absent removes the name. A Git-shared folder can also offer pinned and delete. Never answer for the human. Then rerun the same command with `--resolve NAME=<choice>` for every name (`NAME@TARGET=local|remote` for a platform row) and `--conflict <conflict_id>`.',
        '- `SECRETS_CONFLICT_STALE` means Capy moved since: show the fresh rows and ask again.',
        '- If a JSON result has an `elicitation`, write its `display` table in your reply exactly as given (never shorten or reorder it, never put it inside the question). Then ask its short `question` as an elicitation with your question tool: one question per field, every field of the form together in one go (never one, then the next), using the field\'s own `question` followed by its `description` when it has them, and offering its `options` (or its `default`) as the choices. ' + ASK_RULES_TEXT + ' Without a question tool, end your reply with the `question` and wait for the human to answer in chat. When the elicitation has `instructions`, follow them; its `next` lists what is still to come, so carry on without asking whether to go on. Then run the elicitation\'s answer command at once with what the human chose. Never answer it yourself and never add `--yes` on your own.',
        '- Only when the human asks to create a project, run `capy project create --json`, adding the name, `--branch <branch>` and `--protected yes|no` only if the human already gave them. It creates nothing until it has all three and returns an `elicitation` asking for the rest: that is how you ask the human, so do not ask your own question first.',
        "- Only when the human asks to delete a project, run `capy project delete <name> --json` with the name they gave and without `--yes`, even if this folder's project is deleted or is a different one: it looks the name up in the organization, not in this folder. It changes nothing and returns an `elicitation`: that is how you ask the human, so do not ask your own question first. Only an org owner or admin can delete or restore a project.",
        "- `PROJECT_DELETED`, or `project.state` `\"deleted\"` in `capy info --json`, means an org owner or admin deleted this folder's project. Stop and tell the human. An org owner or admin can restore it with `capy project restore <project_id>` (the id is in `keep.lock`). Never create a new project and never edit `keep.lock`. This is about this folder only: it never stops a delete or restore the human asked for by name.",
        "- Only when the human asks to rename a project, run `capy projects rename <new-name> --json` in the project's folder, or add `--project-id <id>` to run it anywhere. Only an org owner or admin can rename a project.",
        '- Only when the human asks to delete a Capy branch, run `capy branch -D <name> --json` without `--yes`. It deletes nothing and returns an `elicitation`: that is how you ask the human, so do not ask your own question first.',
        "- In a folder that has `keep.lock` and no `.env` (a fresh clone or worktree), run `capy checkout <branch> --json` with the branch the human names. It writes that branch's `.env`.",
        '- `capy users`, `capy projects`, `capy secrets` and `capy invite` need no project folder. `ORG_SELECTION_REQUIRED` means the account is in several organizations and the folder names none: it returns an `elicitation` asking which, so ask the human and never pick one yourself.',
        '- Never print, log, or commit secret values.',
        '- To set a value, pipe it from the command that produces it: `<cmd> | capy edit NAME --json`. Never put a value in a command argument, an `echo`, or a heredoc — it would land in your context and the shell history.',
        '<!-- capy:agents:end -->',
      ].join('\n'),
    );
  });
});

describe('detectNewline (majority vote, ties default to LF)', () => {
  test('LF-only content is LF', () => {
    expect(detectNewline('a\nb\n')).toBe('\n');
  });
  test('CRLF-only content is CRLF', () => {
    expect(detectNewline('a\r\nb\r\n')).toBe('\r\n');
  });
  test('a single stray CRLF pasted into an otherwise-LF file does NOT flip the whole file to CRLF', () => {
    // 4 lone-LF newlines vs 1 CRLF: LF wins the majority.
    expect(detectNewline('a\nb\nc\nd\ne\r\n')).toBe('\n');
  });
  test('more CRLF lines than lone-LF lines: CRLF wins', () => {
    expect(detectNewline('a\r\nb\r\nc\r\nd\n')).toBe('\r\n');
  });
  test('a tie defaults to LF', () => {
    expect(detectNewline('a\r\nb\n')).toBe('\n');
  });
  test('empty content defaults to LF', () => {
    expect(detectNewline('')).toBe('\n');
  });
});

describe('classifyMarkers', () => {
  test('absent: no markers at all', () => {
    expect(classifyMarkers('# hello\n')).toEqual({ kind: 'absent' });
  });
  test('present: exactly one begin and one end, in order', () => {
    const content = `before\n${AGENTS_BLOCK}\nafter\n`;
    expect(classifyMarkers(content).kind).toBe('present');
  });
  test('malformed: begin without end', () => {
    expect(classifyMarkers(`x\n${AGENTS_BLOCK_BEGIN}\ny\n`).kind).toBe('malformed');
  });
  test('malformed: end without begin', () => {
    expect(classifyMarkers(`x\n${AGENTS_BLOCK_END}\ny\n`).kind).toBe('malformed');
  });
  test('malformed: duplicated begin', () => {
    const content = `${AGENTS_BLOCK_BEGIN}\n${AGENTS_BLOCK_BEGIN}\n${AGENTS_BLOCK_END}\n`;
    expect(classifyMarkers(content).kind).toBe('malformed');
  });
  test('malformed: duplicated end', () => {
    const content = `${AGENTS_BLOCK_BEGIN}\n${AGENTS_BLOCK_END}\n${AGENTS_BLOCK_END}\n`;
    expect(classifyMarkers(content).kind).toBe('malformed');
  });
  test('malformed: end appears before begin', () => {
    const content = `${AGENTS_BLOCK_END}\nstuff\n${AGENTS_BLOCK_BEGIN}\n`;
    expect(classifyMarkers(content).kind).toBe('malformed');
  });

  describe('markers inside a fenced code block are inert (documentation examples)', () => {
    test('a marker pair shown only inside a ``` fence is treated as absent', () => {
      const content = [
        '# README',
        'Here is what the block looks like:',
        '```',
        AGENTS_BLOCK_BEGIN,
        '## Secrets (Capy)',
        AGENTS_BLOCK_END,
        '```',
        '',
      ].join('\n');
      expect(classifyMarkers(content)).toEqual({ kind: 'absent' });
      expect(hasCurrentBlock(content)).toBe(false);
    });

    test('a real marker pair outside the fence is still detected even when the fence also shows example markers', () => {
      const content = [
        '# README',
        'Example:',
        '```',
        AGENTS_BLOCK_BEGIN,
        AGENTS_BLOCK_END,
        '```',
        '',
        AGENTS_BLOCK,
        '',
      ].join('\n');
      const state = classifyMarkers(content);
      expect(state.kind).toBe('present');
      expect(hasCurrentBlock(content)).toBe(true);
    });

    test('upsertAgentsBlock inserts a real block rather than "updating" an example inside a fence', () => {
      const existing = ['# README', '```', AGENTS_BLOCK_BEGIN, AGENTS_BLOCK_END, '```', ''].join('\n');
      const result = unwrapOk(upsertAgentsBlock(existing));
      expect(result.action).toBe('updated'); // absent (fenced doesn't count) -> block appended
      expect(result.content.startsWith(existing)).toBe(true);
      expect(result.content).toContain(AGENTS_BLOCK);
      // The original fenced example text is untouched.
      expect(result.content).toContain('```\n<!-- capy:agents:begin -->\n<!-- capy:agents:end -->\n```');
    });

    test('an unterminated fence runs to EOF, so a marker after an opening ``` with no closing fence is also inert', () => {
      const content = ['# README', '```', AGENTS_BLOCK].join('\n');
      expect(classifyMarkers(content)).toEqual({ kind: 'absent' });
    });

    test('~~~ fences are recognized too (both are valid CommonMark fence markers)', () => {
      const content = [
        '# README',
        'Here is what the block looks like:',
        '~~~',
        AGENTS_BLOCK_BEGIN,
        '## Secrets (Capy)',
        AGENTS_BLOCK_END,
        '~~~',
        '',
      ].join('\n');
      expect(classifyMarkers(content)).toEqual({ kind: 'absent' });
      expect(hasCurrentBlock(content)).toBe(false);
    });

    test('a real marker pair outside a ~~~ fence is still detected', () => {
      const content = ['# README', '~~~', AGENTS_BLOCK_BEGIN, AGENTS_BLOCK_END, '~~~', '', AGENTS_BLOCK, ''].join('\n');
      expect(classifyMarkers(content).kind).toBe('present');
      expect(hasCurrentBlock(content)).toBe(true);
    });
  });
});

describe('upsertAgentsBlock', () => {
  test('null (file does not exist) creates it', () => {
    const result = unwrapOk(upsertAgentsBlock(null));
    expect(result.action).toBe('created');
    expect(result.content.startsWith(AGENTS_BLOCK_BEGIN)).toBe(true);
    expect(result.content.endsWith('\n')).toBe(true);
  });

  test('existing file with no markers appends the block, preserving all prior bytes', () => {
    const existing = '# My repo\n\nSome docs here.\n';
    const result = unwrapOk(upsertAgentsBlock(existing));
    expect(result.action).toBe('updated');
    expect(result.content.startsWith(existing)).toBe(true);
    expect(result.content).toContain(AGENTS_BLOCK);
  });

  test('is idempotent: running twice on an up-to-date file reports unchanged and produces byte-identical content', () => {
    const first = unwrapOk(upsertAgentsBlock('# repo\n'));
    const second = unwrapOk(upsertAgentsBlock(first.content));
    expect(second.action).toBe('unchanged');
    expect(second.content).toBe(first.content);
  });

  test('replaces stale block content in place, preserving everything outside the markers', () => {
    const before = '# repo\n\n';
    const after = '\n## Other section\nkept as-is\n';
    const stale = `${before}${AGENTS_BLOCK_BEGIN}\nold stale content\n${AGENTS_BLOCK_END}${after}`;
    const result = unwrapOk(upsertAgentsBlock(stale));
    expect(result.action).toBe('updated');
    expect(result.content).toBe(`${before}${AGENTS_BLOCK}${after}`);
  });

  test('refuses on malformed markers without touching the content', () => {
    const malformed = `# repo\n${AGENTS_BLOCK_BEGIN}\nno end marker\n`;
    const result = upsertAgentsBlock(malformed);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.code).toBe(ERROR_CODES.AGENTS_BLOCK_MALFORMED);
  });
});

describe('append <-> remove is an exact round trip', () => {
  // The whole point of the fixed (existing-independent) separator: these
  // pairs must restore the ORIGINAL byte-for-byte, for every combination of
  // newline style and trailing-newline state.
  const cases: Array<[string, string]> = [
    ['LF, no trailing newline', '# Title\n\nSome text'],
    ['LF, with a trailing newline', '# Title\n\nSome text\n'],
    ['LF, empty file', ''],
    ['LF, single line, no newline', 'just one line'],
    ['CRLF, no trailing newline', '# Title\r\n\r\nSome text'],
    ['CRLF, with a trailing newline', '# Title\r\n\r\nSome text\r\n'],
    ['LF, already has trailing blank lines', 'abc\n\n\n'],
  ];

  for (const [label, existing] of cases) {
    test(`${label}: upsert then remove restores the original exactly`, () => {
      const inserted = unwrapOk(upsertAgentsBlock(existing));
      const removed = unwrapOk(removeAgentsBlock(inserted.content));
      // The block was always present after upsert, so remove always reports
      // "removed" (it did remove something) — even when that leaves the file
      // empty, which is what "original was empty" looks like here.
      expect(removed.action).toBe('removed');
      expect(removed.content).toBe(existing);
    });
  }

  test('validator repro: "# Title\\n\\nSome text" round-trips exactly (no stray trailing newlines)', () => {
    const existing = '# Title\n\nSome text';
    const inserted = unwrapOk(upsertAgentsBlock(existing));
    const removed = unwrapOk(removeAgentsBlock(inserted.content));
    expect(removed.content).toBe(existing);
    expect(removed.content).not.toMatch(/\n\n\n$/);
  });

  test('the CRLF equivalent of the validator repro round-trips exactly', () => {
    const existing = '# Title\r\n\r\nSome text';
    const inserted = unwrapOk(upsertAgentsBlock(existing));
    const removed = unwrapOk(removeAgentsBlock(inserted.content));
    expect(removed.content).toBe(existing);
  });

  test('a file that is ONLY the block (created, never had other content) restores to empty', () => {
    const created = unwrapOk(upsertAgentsBlock(null));
    const removed = unwrapOk(removeAgentsBlock(created.content));
    expect(removed.action).toBe('removed');
    expect(removed.content).toBe('');
  });
});

describe('removeAgentsBlock', () => {
  test('absent: nothing to remove', () => {
    const existing = '# repo\nno block here\n';
    const result = unwrapOk(removeAgentsBlock(existing));
    expect(result.action).toBe('absent');
    expect(result.content).toBe(existing);
  });

  test('strips up to the fixed separator budget (2 before, 1 after), capped at what is actually present — block truly at EOF', () => {
    // Only 1 newline before the block (less than the 2-newline budget) and
    // nothing after at all — this IS the "appended at EOF" shape, so the
    // full inverse applies. Remove takes only what's there, never negative.
    const content = `# repo\n${AGENTS_BLOCK}`;
    const result = unwrapOk(removeAgentsBlock(content));
    expect(result.action).toBe('removed');
    expect(result.content).toBe('# repo');
  });

  test('refuses on malformed markers', () => {
    const malformed = `${AGENTS_BLOCK_END}\nstuff\n${AGENTS_BLOCK_BEGIN}\n`;
    const result = removeAgentsBlock(malformed);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.code).toBe(ERROR_CODES.AGENTS_BLOCK_MALFORMED);
  });

  describe('an interior block (something follows it): never join the surrounding lines', () => {
    // Coordinator repro (FIX-FIRST round 3): unconditional stripping of up to
    // 2 newlines before / 1 after joined "text" and "More" into "textMore".
    // Fix: when `after` is non-empty, `before` is left completely untouched;
    // only the ONE newline that is never "content" — the mandatory
    // terminator ending the block's own last line — comes off `after`.

    test('LF: exactly one newline before, one after — before untouched, after loses only its own terminator', () => {
      const existing = `text\n${AGENTS_BLOCK}\nMore\n`;
      const result = unwrapOk(removeAgentsBlock(existing));
      expect(result.content).toBe('text\nMore\n');
    });

    test('LF: two newlines before (a real blank line) — before is STILL untouched, not eaten', () => {
      const existing = `text\n\n${AGENTS_BLOCK}\nMore\n`;
      const result = unwrapOk(removeAgentsBlock(existing));
      expect(result.content).toBe('text\n\nMore\n');
    });

    test('CRLF: the same shape, CRLF throughout', () => {
      const block = blockForNewline('\r\n');
      const existing = `text\r\n${block}\r\nMore\r\n`;
      const result = unwrapOk(removeAgentsBlock(existing));
      expect(result.content).toBe('text\r\nMore\r\n');
    });

    test('CRLF: two CRLF before (a real blank line) — before is still untouched', () => {
      const block = blockForNewline('\r\n');
      const existing = `text\r\n\r\n${block}\r\nMore\r\n`;
      const result = unwrapOk(removeAgentsBlock(existing));
      expect(result.content).toBe('text\r\n\r\nMore\r\n');
    });

    test('block at the very start of the file: nothing before to touch, only the terminator comes off after', () => {
      const existing = `${AGENTS_BLOCK}\nMore\n`;
      const result = unwrapOk(removeAgentsBlock(existing));
      expect(result.content).toBe('More\n');
    });

    test('block in the middle, right after a fenced code example: the fence\'s own closing newline survives', () => {
      const existing = ['# Docs', '```', 'some code', '```', '', AGENTS_BLOCK, 'More docs', ''].join('\n');
      const result = unwrapOk(removeAgentsBlock(existing));
      // Nothing before the block is touched — the fence's "```\n" (and the
      // blank line after it) survive exactly as they were.
      expect(result.content).toBe(['# Docs', '```', 'some code', '```', '', 'More docs', ''].join('\n'));
    });

    test('block appended at the very end (nothing follows): this is the OTHER case — the fixed budget applies, unlike the interior cases above', () => {
      // Via the real appendBlock path (upsertAgentsBlock on a file with no
      // markers yet) rather than a hand-crafted string, so this test can't
      // drift from what append actually produces.
      const inserted = unwrapOk(upsertAgentsBlock('text\n'));
      const result = unwrapOk(removeAgentsBlock(inserted.content));
      expect(result.content).toBe('text\n');
    });
  });
});

describe('hasCurrentBlock', () => {
  test('false when absent', () => {
    expect(hasCurrentBlock('# repo\n')).toBe(false);
  });
  test('true when present and current', () => {
    expect(hasCurrentBlock(`# repo\n\n${AGENTS_BLOCK}\n`)).toBe(true);
  });
  test('false when present but stale', () => {
    expect(hasCurrentBlock(`${AGENTS_BLOCK_BEGIN}\nstale\n${AGENTS_BLOCK_END}\n`)).toBe(false);
  });
  test('false when malformed', () => {
    expect(hasCurrentBlock(`${AGENTS_BLOCK_BEGIN}\nno end\n`)).toBe(false);
  });
});
