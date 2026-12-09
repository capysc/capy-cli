import { lstatSync, realpathSync, rmdirSync, unlinkSync, type Stats } from 'fs';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

/**
 * What `capy help --json` (`conventions.pairing`) tells an agent about `capy pair`: the one agent flow
 * (`pairAgentCommand.ts`) and how to show its link step. A runtime contract, not a remembered preference or an
 * agent configuration file.
 *
 * COPY-FLAG: every sentence below is minimal and neutral, awaiting approval. One is adapted from an earlier sentence
 * (the remote-runtime one), which keeps its wording except for the field names.
 */
/**
 * CAP-888: how the pairing QR reaches the human. The AGENTS block, `conventions.pairing` and the README all carry this
 * exact sentence, and a test fails if they drift apart. An attached file is not an image the human can scan.
 */
export const PAIRING_QR_IMAGE_RULE =
  'Show the QR as an image the human can scan right in the conversation: if your client can show images or HTML widgets, show the PNG inline with `qr.image.data_uri` as the image source (a wait response has no data URI, so read `qr.image.file` and show it inline the same way). An attached file, a download link or a file path is not showing the QR.';

/**
 * CAP-900: the link always reaches the human as text. The link instructions, the AGENTS block, `conventions.pairing` and
 * the README all carry this exact sentence, and a test fails if they drift apart.
 */
export const PAIR_LINK_TEXT_RULE =
  'Every time you show a link (the first one and each PAIR_LINK_RENEWED), write the `url` as a clickable link, with the `code`, `fingerprint` and `expires_at`, as plain text in your reply. The QR is an addition, never the only way: not every agent or client can show images.'; // COPY-FLAG

/**
 * CAP-987 (2026-12-02, smolvm fresh-user run 1): when the QR can't be an image. It sits in the link result itself,
 * because a fresh agent never reads `capy help --json`; there it lived only in `conventions.pairing`, so a terminal
 * agent showed no QR at all.
 */
export const PAIR_QR_TEXT_RULE =
  'If you cannot show an image, put `qr.text` in a code block, but only if your client is a real terminal with a monospace grid and no extra line spacing; otherwise say plainly that the QR cannot be shown here.'; // COPY-FLAG

/**
 * CAP-987 (spec 3q, Vincent 2026-12-02): the link ends the agent's turn. In run 1 the agent read "show the link, then run
 * `answer.wait` at once" and went straight into the 10-minute wait with the link only in its thinking, so the human saw
 * nothing until their own message moved the wait aside. A turn's final reply is what every client shows.
 */
export const PAIR_END_TURN_RULE =
  'Then ask the human to approve the link and paste back the 4-character one-time code Keep shows them, and end your turn: run no command, `answer.wait` included, until the human replies. A link that is only in your thinking or in a tool result never reaches them.'; // COPY-FLAG

/** CAP-987: what the agent runs once the human replies to a link. */
export const PAIR_REPLY_RULE =
  'When the human replies with the 4-character one-time code, not the 8-character code in the link, run `answer.wait` with `--code <code>`, even if the link has expired since. If they say stop, run `capy pair --cancel --json` (`capy --remote --cancel --json` for a sign-in link). When they reply with anything else (approved, done, the link expired), run `answer.wait` in the foreground. It can take up to 9 minutes, because it returns only when something changes, so give it a tool timeout of at least 10 minutes. It exits 3 with PAIR_CODE_REQUIRED once they have approved (ask them for the code), with PAIR_LINK_RENEWED and a new link if the old one expired, or with PAIR_STILL_WAITING if nothing changed. Show any link it returns the same way and end your turn again.'; // COPY-FLAG

/**
 * CAP-1039: when an agent signs in and when it pairs. One sentence, shared by the pairing presentation,
 * the AGENTS block, the elicitation help and the README, so every agent reads the same rule.
 */
export const SIGN_IN_OR_PAIR_RULE =
  'Signing in and pairing are different. You never run a sign-in command: any `--json` command that needs a sign-in starts one by itself and refuses with PAIR_APPROVAL_PENDING (exit 3), a sign-in link and `rerun` (your own command); show the link as below and, once the human is signed in, run `rerun`. Signing in sends no keys (`"keys": "not_sent"`). Pair only to bring this project\'s keys to a machine that has none: when a command refuses with ORG_KEYS_MISSING, or when its `next_command` is `capy pair --json`, run `capy pair --title "<what you are doing and why>" --description "<what you will do once signed in>" --json` in your own words, without asking the human anything first and with no other flags (`capy setup` pairs a new machine by itself and takes the same two flags). Keep shows the title and description to the human. Pairing signs in too and decides whether this machine gets the organization keys or a new organization; when the keys are here already, it only signs in (`"keys": "already_present"`). Every sign-in and every pairing ends with the one-time code Keep shows the human.'; // COPY-FLAG (CAP-1039)

/** CAP-913: the renewal cap, unchanged by CAP-987. */
export const PAIR_RENEWAL_CAP_RULE =
  'The CLI renews a link at most 4 times; when the last one expires it exits 3 with PAIR_EXPIRED and a confirm: only then ask the human whether to start again, and run `answer.yes` if they say yes. Never start a new pairing or sign-in for an expired link any other way, and never fill in the one-time code yourself.'; // COPY-FLAG

/**
 * CAP-897: what every `link` elicitation says to do next, in its own `instructions` field. An agent in a fresh folder
 * has no AGENTS block yet and may never read `capy help --json`, so the link response itself has to carry everything:
 * how to show the link and QR, ending the turn (CAP-987), what to run on the reply, and the renewal cap.
 */
export const PAIR_LINK_INSTRUCTIONS = [
  PAIR_LINK_TEXT_RULE,
  PAIRING_QR_IMAGE_RULE,
  PAIR_QR_TEXT_RULE,
  'Never send the link to an external QR service.', // COPY-FLAG
  PAIR_END_TURN_RULE,
  PAIR_REPLY_RULE,
  PAIR_RENEWAL_CAP_RULE,
].join(' ');

export const PAIRING_PRESENTATION = {
  version: 1,
  command: 'capy pair --title <title> --description <description> --json',
  instructions: [
    SIGN_IN_OR_PAIR_RULE, // CAP-1039: the same sentence as the AGENTS block, the elicitation help and the README
    'The refusal PAIR_APPROVAL_PENDING carries an elicitation of kind "link". Always show the human its `url`, `code`, `fingerprint` and `expires_at`.', // COPY-FLAG
    PAIR_LINK_TEXT_RULE, // CAP-900: the same sentence as the link instructions, the AGENTS block and the README
    PAIRING_QR_IMAGE_RULE, // CAP-888: the same sentence as the AGENTS block and the README
    PAIR_QR_TEXT_RULE, // CAP-987: the same sentence as the link instructions, the AGENTS block and the README
    'Never send the pairing link to an external QR service.', // COPY-FLAG
    PAIR_END_TURN_RULE, // CAP-987
    PAIR_REPLY_RULE, // CAP-987
    'A wait response has no `qr.image.data_uri`: read `qr.image.file` to show its QR inline. A PAIR_LINK_RENEWED carries a new link with its full QR.', // COPY-FLAG
    PAIR_RENEWAL_CAP_RULE, // CAP-913
    'After a wrong code, the wait returns PAIR_CODE_MISMATCH with the code form again. Never fill in the code yourself; only the person who approved can see it.', // COPY-FLAG
  ],
} as const;

/** The PNG's own name and its temp directory's prefix: the only shape `removePairingQrImage` will remove. */
const QR_DIR_PREFIX = 'capy-pair-';
const QR_FILE_NAME = 'pair.png';

export interface PairingQrImage {
  readonly mime_type: 'image/png';
  readonly file: string;
  readonly data_uri: string;
}

/**
 * Makes the PNG QR of `approvalUrl`: a 0600 file in a fresh 0700 temp directory, and the same bytes as a data URI.
 * Encodes the URL it is given and nothing else, even off a TTY and with NO_COLOR set.
 */
export async function createPairingQrImage(approvalUrl: string): Promise<PairingQrImage> {
  const qrCode = await import('qrcode');
  const png = await qrCode.toBuffer(approvalUrl, { type: 'png', margin: 4, scale: 8 });
  const directory = await mkdtemp(path.join(tmpdir(), QR_DIR_PREFIX));
  const file = path.join(directory, QR_FILE_NAME);
  try {
    await writeFile(file, png, { mode: 0o600 });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return { mime_type: 'image/png', file, data_uri: `data:image/png;base64,${png.toString('base64')}` };
}

/** The real path of `target`, or null when it cannot be resolved. */
function realPathOrNull(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

/** The lstat of `target` (a symlink is reported as a symlink), or null when it is not there or cannot be read. */
function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * The real directory `file` may be removed from, or null. Only what `createPairingQrImage` makes qualifies: an
 * absolute path named `pair.png`, whose parent is a real directory (not a symlink) that is a direct child of the real OS
 * temp directory and whose name starts with `capy-pair-`. The path may come back from a file on disk, so everything
 * else (a relative path, another name, another place, a symlinked directory) is refused.
 */
function ownedQrDirectory(file: string): string | null {
  if (!path.isAbsolute(file) || path.basename(file) !== QR_FILE_NAME) return null;
  const directory = path.dirname(file);
  const stat = lstatOrNull(directory);
  if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  const realDirectory = realPathOrNull(directory);
  const realTemp = realPathOrNull(tmpdir());
  if (realDirectory === null || realTemp === null) return null;
  if (path.dirname(realDirectory) !== realTemp || !path.basename(realDirectory).startsWith(QR_DIR_PREFIX)) return null;
  return realDirectory;
}

/** Whether `file` is, or was, a regular file: a missing one counts, a directory or a symlink does not. */
function isRegularFileOrGone(file: string): boolean {
  const stat = lstatOrNull(file);
  return stat === null || (stat.isFile() && !stat.isSymbolicLink());
}

/** Unlinks `target`; whether it was removed. A file that is not there, or that cannot be removed, is false. */
function unlinkQuietly(target: string): boolean {
  try {
    unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

/** Removes `directory` when it is empty; anything else (not empty, already gone, no permission) leaves it. */
function rmdirQuietly(directory: string): void {
  try {
    rmdirSync(directory);
  } catch {
    // Not empty, or already gone: nothing more to remove.
  }
}

/**
 * Removes a PNG made by `createPairingQrImage` and its directory. Best effort: it never throws, and it returns
 * whether it removed the file. A file that is already gone is not an error. Only a regular file named `pair.png` in a
 * real `capy-pair-` directory directly under the real OS temp directory is removed (see `ownedQrDirectory`); anything
 * else is left alone. The directory is only removed when empty.
 */
export function removePairingQrImage(file: string): boolean {
  try {
    const directory = ownedQrDirectory(file);
    if (directory === null) return false;
    const target = path.join(directory, QR_FILE_NAME);
    if (!isRegularFileOrGone(target)) return false;
    const removed = unlinkQuietly(target);
    rmdirQuietly(directory);
    return removed;
  } catch {
    return false;
  }
}
