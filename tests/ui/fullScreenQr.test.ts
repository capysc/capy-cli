/**
 * `src/ui/fullScreenQr.ts` (CAP-692 follow-up) — the full-screen centered
 * QR view shared by `capy transport` and `capy pair`. Exercised with a
 * fake TTY stdin (a real `EventEmitter` plus mocked raw-mode controls,
 * same pattern `tests/ui/maskedLinkPrompt.test.ts` uses) and a fake
 * stdout/getSize/onResize/copy, so nothing here touches a real terminal.
 */
import { EventEmitter } from 'node:events';
import { describe, test, expect, mock } from 'bun:test';
import {
  startFullScreenQrView,
  isFullScreenQrEligible,
  printMaskedLinkFooter,
  type FullScreenQrOptions,
} from '../../src/ui/fullScreenQr';
import type { KeyStdin } from '../../src/ui/maskedLinkPrompt';
import type { RenderedTerminalQr } from '../../src/ui/terminalQr';

const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const ENTER_ALT_SCREEN = '\x1b[?1049h';
const LEAVE_ALT_SCREEN = '\x1b[?1049l';
const CLEAR_AND_HOME = '\x1b[2J\x1b[H';

const QR: RenderedTerminalQr = { text: 'AA\nBB\n' };
const SIZE = { cols: 40, rows: 20 };
const FULL_URL = 'https://keep.capy.sc/transport#3.AAAAAAAAAAAAAAAAAAAAAA.secret-blob';
const MASKED_URL = 'https://keep.capy.sc/transport#…';
const LABEL = 'Open on your other device:';

/** Same fake-stdin shape `maskedLinkPrompt.test.ts` uses: a real `EventEmitter` so `.on('data', …)`/`.removeListener(...)`/`.listenerCount(...)` behave exactly like the real thing, plus mocked TTY-control methods. */
function fakeStdin(): KeyStdin & EventEmitter {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    isTTY: true,
    setRawMode: mock(() => {}),
    resume: mock(() => {}),
    pause: mock(() => {}),
    setEncoding: mock(() => {}),
  }) as unknown as KeyStdin & EventEmitter;
}

/** Every `write()` call recorded on the mock's own call log — read back via `.mock.calls`, never an accumulator this file owns/mutates. */
function fakeStdout() {
  const write = mock((_text: string) => {});
  return { write, text: () => write.mock.calls.map((c) => c[0] as string).join('') };
}

function baseOpts(overrides: Partial<FullScreenQrOptions> = {}): FullScreenQrOptions & { stdin: ReturnType<typeof fakeStdin>; stdout: ReturnType<typeof fakeStdout> } {
  return {
    fullUrl: FULL_URL,
    maskedUrl: MASKED_URL,
    label: LABEL,
    qr: QR,
    stdin: fakeStdin(),
    stdout: fakeStdout(),
    copy: mock(async () => true),
    getSize: mock(() => SIZE),
    onResize: mock(() => mock(() => {})),
    ...overrides,
  } as FullScreenQrOptions & { stdin: ReturnType<typeof fakeStdin>; stdout: ReturnType<typeof fakeStdout> };
}

describe('isFullScreenQrEligible', () => {
  test('true only when not --json, both ends a real TTY, and no NO_COLOR', () => {
    expect(isFullScreenQrEligible(false, { isTTY: true }, { isTTY: true }, false)).toBe(true);
  });

  test('false under --json even when both ends are a TTY', () => {
    expect(isFullScreenQrEligible(true, { isTTY: true }, { isTTY: true }, false)).toBe(false);
  });

  test('false when stdin is not a TTY', () => {
    expect(isFullScreenQrEligible(false, { isTTY: false }, { isTTY: true }, false)).toBe(false);
  });

  test('false when stdout is not a TTY', () => {
    expect(isFullScreenQrEligible(false, { isTTY: true }, { isTTY: false }, false)).toBe(false);
  });

  test('false when NO_COLOR is set, even with both ends a TTY', () => {
    expect(isFullScreenQrEligible(false, { isTTY: true }, { isTTY: true }, true)).toBe(false);
  });
});

describe('startFullScreenQrView — enter/leave sequence and restore', () => {
  test('hides the cursor, enters the alternate screen, then draws — in that order', () => {
    const opts = baseOpts();
    const view = startFullScreenQrView(opts);
    const written = opts.stdout.text();
    const hideAt = written.indexOf(HIDE_CURSOR);
    const enterAt = written.indexOf(ENTER_ALT_SCREEN);
    const clearAt = written.indexOf(CLEAR_AND_HOME);
    expect(hideAt).toBeGreaterThanOrEqual(0);
    expect(enterAt).toBeGreaterThan(hideAt);
    expect(clearAt).toBeGreaterThan(enterAt);
    expect(written).toContain('AA');
    view.stop();
  });

  test('q restores (show cursor, then leave alternate screen) and resolves done', async () => {
    const opts = baseOpts();
    const view = startFullScreenQrView(opts);
    opts.stdin.emit('data', 'q');
    await view.done;
    const written = opts.stdout.text();
    const showAt = written.lastIndexOf(SHOW_CURSOR);
    const leaveAt = written.lastIndexOf(LEAVE_ALT_SCREEN);
    expect(showAt).toBeGreaterThanOrEqual(0);
    expect(leaveAt).toBeGreaterThan(showAt);
  });

  test('stop() restores and resolves done even if the user never pressed a key, and is idempotent', async () => {
    const opts = baseOpts();
    const view = startFullScreenQrView(opts);
    view.stop();
    await view.done;
    expect(opts.stdout.text()).toContain(LEAVE_ALT_SCREEN);
    expect((opts.stdin as unknown as EventEmitter).listenerCount('data')).toBe(0);
    expect(() => view.stop()).not.toThrow();
  });

  test('restores the terminal if the initial draw throws, then rethrows the error', () => {
    const throwingWrite = mock((text: string) => {
      if (text.includes('AA')) throw new Error('boom');
    });
    const opts = baseOpts({ stdout: { write: throwingWrite } as any });
    expect(() => startFullScreenQrView(opts)).toThrow('boom');
    const written = throwingWrite.mock.calls.map((c) => c[0] as string).join('');
    expect(written).toContain(HIDE_CURSOR);
    expect(written).toContain(ENTER_ALT_SCREEN);
    expect(written).toContain(SHOW_CURSOR);
    expect(written).toContain(LEAVE_ALT_SCREEN);
  });
});

describe('startFullScreenQrView — key handling', () => {
  test('r shows the full link without leaking a second stdin listener', () => {
    const wideUrl = `https://keep.capy.sc/transport#${'X'.repeat(100)}`;
    const opts = baseOpts({ fullUrl: wideUrl });
    const view = startFullScreenQrView(opts);
    expect((opts.stdin as unknown as EventEmitter).listenerCount('data')).toBe(1);

    opts.stdin.emit('data', 'r');

    expect((opts.stdin as unknown as EventEmitter).listenerCount('data')).toBe(1);
    const written = opts.stdout.text();
    expect(written).toContain('X'.repeat(SIZE.cols));
    view.stop();
  });

  test('r leaves the alternate screen and prints the full link once, as one unbroken line from column 0', () => {
    const wideUrl = `https://keep.capy.sc/transport#${'X'.repeat(100)}`;
    const opts = baseOpts({ fullUrl: wideUrl });
    const view = startFullScreenQrView(opts);

    opts.stdin.emit('data', 'r');

    const written = opts.stdout.text();
    // The link is printed after leaving the alternate screen, alone on its line:
    // no line break or padding inside it and nothing before it.
    expect(written).toContain(`\n${wideUrl}\n`);
    expect(written.lastIndexOf(`\n${wideUrl}\n`)).toBeGreaterThan(written.indexOf(LEAVE_ALT_SCREEN));
    // Never cut into terminal-width rows.
    expect(written).not.toContain(`${'X'.repeat(SIZE.cols)}\n${'X'.repeat(10)}`);
    view.stop();
  });

  test('after r, q leaves the alternate screen only once, so nothing overwrites the revealed link', async () => {
    const opts = baseOpts();
    const view = startFullScreenQrView(opts);

    opts.stdin.emit('data', 'r');
    opts.stdin.emit('data', 'q');
    await view.done;

    const written = opts.stdout.text();
    // A second leave restores the cursor saved on entry, which puts the next
    // output on top of the revealed link.
    expect(written.split(LEAVE_ALT_SCREEN).length - 1).toBe(1);
    expect(written.lastIndexOf(LEAVE_ALT_SCREEN)).toBeLessThan(written.lastIndexOf(`\n${FULL_URL}\n`));
    expect(written.lastIndexOf(SHOW_CURSOR)).toBeGreaterThan(written.lastIndexOf(`\n${FULL_URL}\n`));
  });

  test('after r, stop() also leaves the alternate screen only once', async () => {
    const opts = baseOpts();
    const view = startFullScreenQrView(opts);

    opts.stdin.emit('data', 'r');
    view.stop();
    await view.done;

    expect(opts.stdout.text().split(LEAVE_ALT_SCREEN).length - 1).toBe(1);
  });

  test('after r, process exit leaves the alternate screen only once', () => {
    const opts = baseOpts();
    const exitListenersBefore = process.listeners('exit');
    const view = startFullScreenQrView(opts);

    opts.stdin.emit('data', 'r');
    const added = process.listeners('exit').filter((l) => !exitListenersBefore.includes(l));
    expect(added.length).toBe(1);
    added.forEach((l) => (l as () => void)());

    expect(opts.stdout.text().split(LEAVE_ALT_SCREEN).length - 1).toBe(1);
    view.stop();
  });

  test('c on a real terminal also sends the OSC 52 copy request, and reports copied even when the local helper fails', async () => {
    const write = mock((_text: string) => {});
    const stdout = { write, isTTY: true, text: () => write.mock.calls.map((c) => c[0] as string).join('') };
    const opts = baseOpts({ stdout, copy: mock(async () => false) } as unknown as Partial<FullScreenQrOptions>);
    const view = startFullScreenQrView(opts);

    opts.stdin.emit('data', 'c');
    await Promise.resolve();
    await Promise.resolve();

    const written = stdout.text();
    expect(written).toContain(`\x1b]52;c;${Buffer.from(FULL_URL, 'utf8').toString('base64')}\x07`);
    expect(written).toContain('Copied to clipboard');
    view.stop();
  });

  test('c on a pipe sends no OSC 52 request, so the link never lands in a log', async () => {
    const opts = baseOpts({ copy: mock(async () => false) });
    const view = startFullScreenQrView(opts);

    opts.stdin.emit('data', 'c');
    await Promise.resolve();
    await Promise.resolve();

    expect(opts.stdout.text()).not.toContain('\x1b]52;');
    view.stop();
  });

  // The link block is at the top of the screen (Vince, 2026-12-06), so the copy result is
  // drawn under the key hint, where it is always visible, instead of appended at the bottom.
  test('c calls the injected copy() and redraws once with the result under the key hint', async () => {
    const opts = baseOpts();
    const view = startFullScreenQrView(opts);
    const clearCountBefore = opts.stdout.text().split(CLEAR_AND_HOME).length - 1;

    opts.stdin.emit('data', 'c');
    await Promise.resolve();
    await Promise.resolve();

    expect(opts.copy).toHaveBeenCalledTimes(1);
    expect(opts.copy).toHaveBeenCalledWith(FULL_URL);
    const written = opts.stdout.text();
    const lastFrame = written.slice(written.lastIndexOf(CLEAR_AND_HOME));
    expect(written.split(CLEAR_AND_HOME).length - 1).toBe(clearCountBefore + 1);
    expect(lastFrame.indexOf('Copied to clipboard')).toBeGreaterThan(lastFrame.indexOf(MASKED_URL));
    expect(lastFrame.indexOf('Copied to clipboard')).toBeLessThan(lastFrame.indexOf('BB'));
    expect((opts.stdin as unknown as EventEmitter).listenerCount('data')).toBe(1);
    view.stop();
  });

  test('the link, its keys and its detail lines are drawn above the QR code, and paragraphs below it', () => {
    const opts = baseOpts({ linkDetailLines: ['Expires soon'], paragraphLines: ['A paragraph.'] });
    const view = startFullScreenQrView(opts);

    const frame = opts.stdout.text();
    const link = frame.indexOf(MASKED_URL);
    const detail = frame.indexOf('Expires soon');
    const qr = frame.indexOf('BB');
    const paragraph = frame.indexOf('A paragraph.');
    expect(link).toBeGreaterThanOrEqual(0);
    expect(detail).toBeGreaterThan(link);
    expect(qr).toBeGreaterThan(detail);
    expect(paragraph).toBeGreaterThan(qr);
    view.stop();
  });

  test('an unrecognized key is ignored — no crash, listener stays attached', () => {
    const opts = baseOpts();
    const view = startFullScreenQrView(opts);
    opts.stdin.emit('data', 'x');
    expect((opts.stdin as unknown as EventEmitter).listenerCount('data')).toBe(1);
    view.stop();
  });
});

describe('startFullScreenQrView — resize', () => {
  test('a resize (via the injected onResize) redraws at the current size without leaking listeners, and tears down its own resize subscription on the next transition', () => {
    const unsub1 = mock(() => {});
    const unsub2 = mock(() => {});
    const onResize = mock((_cb: () => void) => unsub1).mockImplementationOnce((_cb: () => void) => unsub1).mockImplementationOnce((_cb: () => void) => unsub2);
    const opts = baseOpts({ onResize: onResize as any });
    const view = startFullScreenQrView(opts);

    expect(onResize).toHaveBeenCalledTimes(1);
    const resizeCb = onResize.mock.calls[0][0] as () => void;
    const clearCountBefore = opts.stdout.text().split(CLEAR_AND_HOME).length - 1;

    resizeCb();

    expect(unsub1).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledTimes(2);
    const clearCountAfter = opts.stdout.text().split(CLEAR_AND_HOME).length - 1;
    expect(clearCountAfter).toBe(clearCountBefore + 1);
    expect((opts.stdin as unknown as EventEmitter).listenerCount('data')).toBe(1);

    view.stop();
    expect(unsub2).toHaveBeenCalledTimes(1);
  });
});

describe('printMaskedLinkFooter', () => {
  test('writes the masked link as an OSC 8 hyperlink (full url as click target), extra lines, and a trailing blank line', () => {
    const stdout = fakeStdout();
    printMaskedLinkFooter(stdout, { fullUrl: FULL_URL, maskedUrl: MASKED_URL, label: LABEL, extraLines: ['Expires soon'] });
    const text = stdout.text();
    expect(text).toContain(`\x1b]8;;${FULL_URL}\x1b\\`);
    expect(text).toContain(MASKED_URL);
    expect(text).toContain(LABEL);
    expect(text).toContain('Expires soon');
    expect(text.endsWith('\n\n')).toBe(true);
  });

  test('with no extra lines, still ends with a trailing blank line', () => {
    const stdout = fakeStdout();
    printMaskedLinkFooter(stdout, { fullUrl: FULL_URL, maskedUrl: MASKED_URL, label: LABEL });
    expect(stdout.text().endsWith('\n\n')).toBe(true);
  });
});
