import { spawn } from 'child_process';

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;
const GREEN = (s: string) => `\x1b[32m${s}\x1b[0m`;
const DIM = (s: string) => `\x1b[90m${s}\x1b[0m`;

/** Construction, not mutation: `spawn` either returns the child synchronously or throws — this just turns the throw into a `null` return instead of a reassigned-after-declaration binding. (CAP-684 follow-up cleanup: this function's caller, `copyToClipboard`, is what this change touches.) */
function trySpawn(cmd: string, args: string[]) {
  try {
    return spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
  } catch {
    return null;
  }
}

function spawnCopy(cmd: string, args: string[], text: string): Promise<boolean> {
  const child = trySpawn(cmd, args);
  if (!child) return Promise.resolve(false);
  return new Promise((resolve) => {
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
    child.stdin.end(text);
  });
}

/**
 * The OSC 52 sequence that asks the TERMINAL to put `text` on its own clipboard.
 * A local clipboard helper (pbcopy, xclip) copies on the machine the CLI runs on,
 * which is the wrong machine over SSH, in a container or in a VM. OSC 52 travels
 * down the terminal connection instead, so the copy lands where the person is.
 * The terminal does not answer, so sending it is not proof that it copied.
 */
export function osc52Copy(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

/**
 * Writes the OSC 52 copy request when `out` is a real terminal. Returns whether it was sent.
 * A pipe or a file gets nothing, so the sequence (which carries the text) never lands in a log.
 */
export function sendTerminalCopy(out: { write(text: string): unknown; readonly isTTY?: boolean }, text: string): boolean {
  if (out.isTTY !== true) return false;
  out.write(osc52Copy(text));
  return true;
}

/** Exported for `maskedLinkPrompt.ts`'s `c`-to-copy handler, which manages its own raw-mode prompt and calls this directly rather than going through `promptCopyToClipboard`'s own prompt-and-wait loop. */
export async function copyToClipboard(text: string): Promise<boolean> {
  const platform = process.platform;
  if (platform === 'darwin') return spawnCopy('pbcopy', [], text);
  if (platform === 'win32') return spawnCopy('clip', [], text);
  const candidates: [string, string[]][] = [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
  for (const [cmd, args] of candidates) {
    if (await spawnCopy(cmd, args, text)) return true;
  }
  return false;
}

/**
 * Prompts the user to press `c` to copy text to the clipboard.
 * No-op when stdin is not a TTY (scripts, CI). Returns when the user
 * presses any key.
 */
export async function promptCopyToClipboard(text: string, indent = '  '): Promise<void> {
  if (!process.stdin.isTTY) return;

  process.stdout.write(`${indent}${DIM('Press')} ${B('c')} ${DIM(`to copy, or any other key to continue...`)} `);

  const key = await new Promise<string>((resolve) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (data: string) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      resolve(data);
    };
    stdin.on('data', onData);
  });

  process.stdout.write('\n');

  if (key === '\u0003') {
    process.exit(130);
  }

  if (key.toLowerCase() !== 'c') return;

  const ok = await copyToClipboard(text);
  if (ok) {
    console.log(`${indent}${GREEN('✓ Copied to clipboard')}`);
  } else {
    console.log(`${indent}${DIM('Could not access clipboard — copy the command above manually.')}`);
  }
}
