/**
 * Full-screen centered QR view for `capy transport` and `capy pair`
 * (CAP-692 follow-up) — shared by both commands so they behave identically.
 *
 * Only used in a real interactive TTY (both stdin AND stdout, not `--json`,
 * not `NO_COLOR` — see {@link isFullScreenQrEligible}, the same bar
 * `maskedLinkPrompt.ts`'s `isInteractiveLinkPrompt` sets for the plain
 * masked-link prompt, plus the `NO_COLOR` check this fancier view adds on
 * top). Everywhere else, callers keep today's inline behaviour unchanged —
 * this module is never imported into that path at all.
 *
 * Sequence: the caller prints its own intro copy inline FIRST (so it stays
 * in scrollback), then calls {@link startFullScreenQrView}, which enters
 * the terminal's alternate screen (`\x1b[?1049h`), hides the cursor, and
 * draws the QR centered both ways with the masked link + key hints +
 * expiry centered directly under it (via `qrScreenLayout.ts`). `c`/`r`/`q`
 * reuse the exact same reducer `maskedLinkPrompt.ts` uses
 * (`attachMaskedLinkKeyListener`/`handleMaskedLinkKey`) — no duplicated
 * state machine. `r` (reveal) leaves the alternate screen and prints the
 * full link on the ordinary screen as one unbroken line; `c` (copy)
 * just appends a confirmation line, same as the non-full-screen prompt.
 * Resize (`SIGWINCH` / stdout `'resize'`) redraws at the new size until the
 * link is revealed; after that nothing is redrawn.
 *
 * On q/Enter/Esc/Ctrl-C, on `stop()`, or on an error during the initial
 * draw, ALWAYS restores (`\x1b[?25h` show cursor, `\x1b[?1049l` leave the
 * alternate screen) before anything else — via try/finally plus a
 * `process.once('exit', ...)` safety net — then the caller prints the
 * masked link + expiry inline as it does today, so scrollback still has
 * them. The terminal is never left stuck in the alternate screen.
 */
import { EventEmitter, once } from 'node:events';
import {
  handleMaskedLinkKey,
  attachMaskedLinkKeyListener,
  HINT_LINE,
  COPIED_LINE,
  COPY_FAILED_LINE,
  type KeyStdin,
  type WritableOut,
  type MaskedLinkAction,
} from './maskedLinkPrompt';
import { oscHyperlink } from './osc8';
import { copyToClipboard, sendTerminalCopy } from './clipboard';
import { layoutQrScreen, visibleWidth, type TerminalSize } from './qrScreenLayout';
import type { RenderedTerminalQr } from './terminalQr';

const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const ENTER_ALT_SCREEN = '\x1b[?1049h';
const LEAVE_ALT_SCREEN = '\x1b[?1049l';
const CLEAR_AND_HOME = '\x1b[2J\x1b[H';

export interface FullScreenQrOptions {
  /** The real, sensitive URL — the QR payload, the OSC 8 click target, and what `r` reveals. */
  readonly fullUrl: string;
  /** The masked text shown on the link line. */
  readonly maskedUrl: string;
  /** Printed before the masked link, e.g. `"Open on your other device:"`. */
  readonly label: string;
  /** The already-rendered half-block QR (see `terminalQr.ts`). */
  readonly qr: RenderedTerminalQr;
  /** Lines directly under the link and its key hint, ABOVE the QR, e.g. `["Code: ABCD-EFGH"]` or `["Expires 2026-…"]`. Callers own their own COPY-FLAGs. */
  readonly linkDetailLines?: readonly string[];
  /** Paragraphs shown BELOW the QR (word-wrapped to the terminal width). The alternate screen hides anything printed before it, so callers pass their intro here. */
  readonly paragraphLines?: readonly string[];
  readonly stdin?: KeyStdin;
  readonly stdout?: WritableOut;
  readonly copy?: (text: string) => Promise<boolean>;
  /** Defaults to real `process.stdout.columns`/`.rows` (80x24 fallback). Injectable so tests never need a real TTY-sized terminal. */
  readonly getSize?: () => TerminalSize;
  /** Subscribes `cb` to a resize; returns an unsubscribe. Defaults to real `SIGWINCH` + stdout `'resize'`. Injectable for tests. */
  readonly onResize?: (cb: () => void) => () => void;
}

export interface FullScreenQrHandle {
  /** Resolves once the view closes (q/Enter/Esc, or `stop()`). */
  readonly done: Promise<void>;
  /** Closes the view (same effect as the user pressing `q`): restores the terminal and resolves `done`. Idempotent. */
  readonly stop: () => void;
}

/**
 * Whether the full-screen view should run at all: both ends a real TTY
 * (same bar `isInteractiveLinkPrompt` uses), never under `--json`, and
 * never with a `NO_COLOR`-style opt-out set (https://no-color.org) — this
 * view is a much bigger terminal decoration than the plain masked-link
 * prompt, so it honors that convention even though the plain prompt
 * doesn't need to.
 */
export function isFullScreenQrEligible(
  json: boolean,
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
  noColor: boolean = typeof process.env.NO_COLOR === 'string' && process.env.NO_COLOR.length > 0,
): boolean {
  if (json) return false;
  if (noColor) return false;
  return stdin.isTTY === true && stdout.isTTY === true;
}

function defaultGetSize(): TerminalSize {
  return { cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 };
}

// Only stdout's 'resize': Node emits it from its own SIGWINCH handler, so
// also subscribing to SIGWINCH ran every resize twice (and, because each run
// starts a new generation, doubled the live generations on every resize).
function defaultOnResize(cb: () => void): () => void {
  process.stdout.on('resize', cb);
  return () => {
    process.stdout.removeListener('resize', cb);
  };
}

/** Word-wraps `line` to `width` visible columns (ANSI/OSC escapes don't count). A single word longer than `width` is left whole. */
function wordWrap(line: string, width: number): readonly string[] {
  const words = line.trim().split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return [''];
  return words.reduce<readonly string[]>((lines, word) => {
    const last = lines[lines.length - 1];
    if (last === undefined) return [word];
    return visibleWidth(`${last} ${word}`) <= width ? [...lines.slice(0, -1), `${last} ${word}`] : [...lines, word];
  }, []);
}

function wrapHeader(lines: readonly string[], cols: number): readonly string[] {
  const width = Math.max(20, Math.min(cols - 4, 76));
  return lines.flatMap((l) => wordWrap(l, width));
}

interface ScreenState {
  readonly revealed: boolean;
  /** The result of the last copy, shown under the key hint. */
  readonly notice?: string;
}

/**
 * The link comes FIRST: label, masked link, key hint, the copy result and the
 * caller's detail lines. On a narrow or short terminal (a phone) the QR code
 * fills the screen, and a link drawn under it is pushed out of view.
 */
function buildLinkLines(opts: FullScreenQrOptions, state: ScreenState, size: TerminalSize): readonly string[] {
  const maskedLine = `${opts.label} ${oscHyperlink(opts.fullUrl, opts.maskedUrl)}`;
  return [maskedLine, HINT_LINE, ...(state.notice ? [state.notice] : []), ...wrapHeader(opts.linkDetailLines ?? [], size.cols)];
}

/**
 * Opens the full-screen view. Entering the alternate screen and the first
 * draw are wrapped in try/finally so a failure anywhere in that sequence
 * still restores the terminal before the error propagates.
 */
export function startFullScreenQrView(opts: FullScreenQrOptions): FullScreenQrHandle {
  const stdin = opts.stdin ?? (process.stdin as unknown as KeyStdin);
  const out = opts.stdout ?? process.stdout;
  const copy = opts.copy ?? copyToClipboard;
  const getSize = opts.getSize ?? defaultGetSize;
  const onResize = opts.onResize ?? defaultOnResize;

  const doneEmitter = new EventEmitter();
  // Bridges the external handle's `stop()` into whichever "generation" of
  // listeners (one per draw — a fresh one is created on every reveal/resize
  // rather than mutating state in place) is currently live. Node's own
  // EventEmitter is the one piece of mutable state here, same carve-out
  // `maskedLinkPrompt.ts` already relies on for `done`.
  const controlEmitter = new EventEmitter();

  // Leaving the alternate screen twice is not harmless: the second
  // `ESC[?1049l` restores the cursor saved on entry, so whatever is printed
  // next overwrites the scrollback above it (the revealed link). Once the
  // link is revealed the view is on the normal screen, and only the cursor
  // is restored from then on.
  const restore = (onAltScreen: boolean): void => {
    out.write(SHOW_CURSOR);
    if (onAltScreen) out.write(LEAVE_ALT_SCREEN);
  };

  const onExitFromAltScreen = (): void => restore(true);
  const onExitAfterReveal = (): void => restore(false);
  process.once('exit', onExitFromAltScreen);

  const finish = (onAltScreen: boolean): void => {
    process.removeListener('exit', onExitFromAltScreen);
    process.removeListener('exit', onExitAfterReveal);
    restore(onAltScreen);
    doneEmitter.emit('done');
  };

  function draw(state: ScreenState): void {
    const size = getSize();
    const qrLines = opts.qr.text.split('\n').filter((l) => l.length > 0);
    const paragraphs = opts.paragraphLines && opts.paragraphLines.length > 0 ? ['', ...wrapHeader(opts.paragraphLines, size.cols)] : [];
    const below = [...qrLines, ...(opts.qr.hint ? [opts.qr.hint] : []), ...paragraphs];
    const layout = layoutQrScreen(size, buildLinkLines(opts, state, size), below);
    // Never write more rows than the screen has: extra rows scroll the
    // alternate screen and smear the next redraw.
    const visible = layout.fits ? layout.lines : layout.lines.slice(0, Math.max(1, size.rows));
    out.write(CLEAR_AND_HOME);
    out.write(visible.join('\n'));
  }

  /**
   * Reveal leaves the alternate screen and prints the link on the ordinary
   * screen: one unbroken line from column 0, in normal scrollback, where a
   * terminal can select it, copy it and detect it as a link. Inside the
   * alternate screen it had to be cut into rows, which put line breaks and
   * padding inside the copied link. Keys stay live (copy, done) and the caller
   * keeps waiting; nothing is redrawn after this.
   */
  function showRevealed(): void {
    process.removeListener('exit', onExitFromAltScreen);
    process.once('exit', onExitAfterReveal);
    restore(true);
    out.write(`\n${opts.fullUrl}\n\n${HINT_LINE}\n`);
  }

  /** One "generation": draws at `state`, attaches its own key + resize listeners, and tears itself down (removing both, plus its `stop` listener) before any transition — reveal, resize, or close. */
  function run(state: ScreenState): void {
    if (!state.revealed) draw(state);

    // Ends this generation exactly once; any late callback from it (a
    // resize or key event already queued) is ignored.
    const generation = new AbortController();

    const teardownGen = (): void => {
      if (generation.signal.aborted) return;
      generation.abort();
      keyListener.stop();
      unsubResize();
      controlEmitter.removeListener('stop', onStop);
      controlEmitter.removeListener('notice', onNotice);
    };

    // The copy result arrives later, possibly after a resize started a newer
    // generation, so it is delivered to whichever generation is live. Under
    // the link it is always on screen; once revealed it is a plain line.
    const onNotice = (line: string): void => {
      if (generation.signal.aborted) return;
      if (state.revealed) {
        out.write(`${line}\n`);
        return;
      }
      teardownGen();
      run({ ...state, notice: line });
    };

    const onStop = (): void => {
      teardownGen();
      finish(!state.revealed);
    };

    const handleAction = (action: MaskedLinkAction): void => {
      if (generation.signal.aborted) return;
      if (action.kind === 'copy') {
        // Fire-and-forget, same as the non-full-screen prompt: never awaited.
        // Ask the terminal too (OSC 52): the local helper copies on this machine,
        // which is the wrong one in a VM, a container or over SSH.
        const sent = sendTerminalCopy(out, opts.fullUrl);
        void copy(opts.fullUrl).then((ok) => {
          controlEmitter.emit('notice', ok || sent ? COPIED_LINE : COPY_FAILED_LINE);
        });
        return;
      }
      if (action.kind === 'reveal') {
        if (state.revealed) return;
        teardownGen();
        showRevealed();
        run({ ...state, revealed: true });
        return;
      }
      if (action.kind === 'done') {
        teardownGen();
        finish(!state.revealed);
        return;
      }
      if (action.kind === 'exit') {
        teardownGen();
        restore(!state.revealed);
        process.exit(130);
      }
    };

    const keyListener = attachMaskedLinkKeyListener(stdin, handleAction);
    const unsubResize = onResize(() => {
      // Once revealed the view is plain scrollback: a resize redraws nothing.
      if (generation.signal.aborted || state.revealed) return;
      teardownGen();
      run(state);
    });
    controlEmitter.once('stop', onStop);
    controlEmitter.on('notice', onNotice);
  }

  try {
    out.write(HIDE_CURSOR);
    out.write(ENTER_ALT_SCREEN);
    run({ revealed: false });
  } catch (err) {
    restore(true);
    throw err;
  }

  return {
    done: once(doneEmitter, 'done').then(() => undefined),
    stop: () => controlEmitter.emit('stop'),
  };
}

// Re-exported so call sites that already imported the pure reducer from
// `maskedLinkPrompt.ts` don't need a second import for the same function.
export { handleMaskedLinkKey };

/**
 * What stays in scrollback once the full-screen view closes — the same end
 * state the non-full-screen masked-link prompt leaves behind (the masked
 * hyperlink line, any extra lines the caller wants under it, then a blank
 * line), printed plainly (no key hint — there is nothing left to press).
 * Shared by `transportCommand.ts`/`pairCommand.ts` so both print the exact
 * same shape after leaving the alternate screen.
 */
export function printMaskedLinkFooter(
  out: WritableOut,
  opts: { fullUrl: string; maskedUrl: string; label: string; extraLines?: readonly string[] },
): void {
  const lines = [
    `  ${opts.label} ${oscHyperlink(opts.fullUrl, opts.maskedUrl)}`,
    ...(opts.extraLines ?? []).map((l) => `  ${l}`),
    '',
  ];
  out.write(`${lines.join('\n')}\n`);
}
