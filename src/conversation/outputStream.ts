/**
 * CAP-930 (spec 3m "Terminal view streams the CLI's output", "How it is built"): what each `capy` run in a Keep
 * conversation writes to stdout and stderr, captured so the run can send it to Keep as sealed `output` records.
 *
 * Rules:
 *   - Everything the run writes is passed through to the real stream unchanged. Capture never changes what the agent sees.
 *   - Before anything is sealed it goes through the one scrubber (CAP-980): known values (every env value and decrypted
 *     value this process read) and secret shapes (keys, tokens, the conversation pin `#k=`) become `[redacted]`. When
 *     the scrubber fails, the text is withheld, never sent as it was.
 *   - Text is scrubbed whole lines at a time, so a value written in two pieces is still seen whole.
 *   - A run sends at most MAX_RUN_OUTPUT_CHARS; the rest is cut with a line saying so.
 *   - Keep never sends keystrokes back. Answers stay one structured answer per question.
 */
import { scrub } from '../utils/scrub';

export type OutputStreamName = 'stdout' | 'stderr';
export interface OutputChunk { readonly stream: OutputStreamName; readonly text: string }
/** A chunk as it waits in the recovery file, scrubbed, until the page's hello lets it be sealed. */
export interface PendingOutput extends OutputChunk { readonly run: number }

/** The sealed body of one `output` record. */
export interface OutputBody { readonly v: 1; readonly run: number; readonly seq: number; readonly stream: OutputStreamName; readonly text: string }

export const MAX_RUN_OUTPUT_CHARS = 200_000;
/** One record's text. Even if every character were JSON-escaped to six bytes it stays under one sealed record. */
export const MAX_PIECE_CHARS = 6_000;
/** What the recovery file keeps before the page has said hello: the latest output, the oldest dropped first. */
export const MAX_PENDING_CHARS = 32_000;
export const WITHHELD = 'Output withheld.\n'; // COPY-FLAG
export const CUT = '\n[Output cut: this run wrote more than Keep shows.]\n'; // COPY-FLAG

/** Scrubbed text, or the withheld line when the scrubber fails: plaintext never goes out on a scrubber error. */
export function scrubbedOutput(text: string, scrubber: (text: string) => string = scrub): string {
  try {
    return scrubber(text);
  } catch {
    return WITHHELD;
  }
}

/** Splits scrubbed text into record-sized pieces, on code points. */
export function pieces(chunk: OutputChunk): OutputChunk[] {
  const points = [...chunk.text];
  const out: OutputChunk[] = [];
  for (let i = 0; i < points.length; i += MAX_PIECE_CHARS) out.push({ stream: chunk.stream, text: points.slice(i, i + MAX_PIECE_CHARS).join('') });
  return out;
}

/** The newest pending output that fits MAX_PENDING_CHARS. */
export function capPending(pending: readonly PendingOutput[]): PendingOutput[] {
  const kept: PendingOutput[] = [];
  let size = 0;
  for (const item of [...pending].reverse()) {
    if (size + item.text.length > MAX_PENDING_CHARS) break;
    kept.unshift(item);
    size += item.text.length;
  }
  return kept;
}

type Write = typeof process.stdout.write;

/** Captures one run's stdout and stderr. */
export class OutputCapture {
  private buffered: OutputChunk[] = [];
  private size = 0;
  private cut = false;
  private restore: (() => void) | null = null;

  constructor(private readonly scrubber: (text: string) => string = scrub) {}

  /** Wraps process.stdout and process.stderr. Every write still reaches the real stream. */
  install(): this {
    if (this.restore !== null) return this;
    const wrap = (target: NodeJS.WriteStream, stream: OutputStreamName): (() => void) => {
      const original: Write = target.write.bind(target) as Write;
      target.write = ((data: unknown, ...rest: unknown[]) => {
        try {
          this.push(stream, typeof data === 'string' ? data : Buffer.isBuffer(data) || data instanceof Uint8Array ? Buffer.from(data).toString('utf8') : '');
        } catch {
          // Capture must never break the run's own output.
        }
        return (original as (...args: unknown[]) => boolean)(data, ...rest);
      }) as Write;
      return () => { target.write = original; };
    };
    const restoreOut = wrap(process.stdout, 'stdout');
    const restoreErr = wrap(process.stderr, 'stderr');
    this.restore = () => { restoreOut(); restoreErr(); };
    return this;
  }

  uninstall(): void {
    this.restore?.();
    this.restore = null;
  }

  /** Adds text the run wrote (or a line the CLI adds itself, such as the command and the printed result). */
  push(stream: OutputStreamName, text: string): void {
    if (this.cut || text.length === 0) return;
    let kept = text;
    if (this.size + kept.length > MAX_RUN_OUTPUT_CHARS) {
      kept = kept.slice(0, Math.max(0, MAX_RUN_OUTPUT_CHARS - this.size)) + CUT;
      this.cut = true;
    }
    this.size += kept.length;
    const last = this.buffered.at(-1);
    if (last !== undefined && last.stream === stream) this.buffered[this.buffered.length - 1] = { stream, text: last.text + kept };
    else this.buffered.push({ stream, text: kept });
  }

  /**
   * The output to send now, scrubbed and in record-sized pieces. Until `final`, an unfinished last line stays behind,
   * so the scrubber always sees whole lines.
   */
  take(final: boolean): OutputChunk[] {
    const ready: OutputChunk[] = [];
    const rest: OutputChunk[] = [];
    this.buffered.forEach((chunk, index) => {
      const lastChunk = index === this.buffered.length - 1;
      if (final || !lastChunk) { ready.push(chunk); return; }
      const end = chunk.text.lastIndexOf('\n') + 1;
      if (end > 0) ready.push({ stream: chunk.stream, text: chunk.text.slice(0, end) });
      if (end < chunk.text.length) rest.push({ stream: chunk.stream, text: chunk.text.slice(end) });
    });
    this.buffered = rest;
    return ready.flatMap((chunk) => pieces({ stream: chunk.stream, text: scrubbedOutput(chunk.text, this.scrubber) }));
  }
}
