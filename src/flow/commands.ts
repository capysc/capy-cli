import { FlowRuntimeError } from '../errors/flowRuntimeError';

/** What an agent can ask a running flow to do. Checked here because it arrives over a socket. */
export type Fetch = Readonly<{ do: 'fetch'; step: string; url: string; method: string; body?: string;
  save: Readonly<Record<string, string>>; made?: string; again: boolean }>;
export type Ask = Readonly<{ do: 'ask'; step: string; question: string; options: readonly Readonly<{ value: string; label: string }>[] }>;
export type Save = Readonly<{ do: 'save'; step: string; values: Readonly<Record<string, string>>;
  /** Text a value has to keep at its end if the person changes it. */
  endings: Readonly<Record<string, string>>; code: string }>;
export type FlowCommand = Fetch | Ask | Save;

type Row = Readonly<Record<string, unknown>>;
const fail = (): never => { throw new FlowRuntimeError('INVALID_FLOW_COMMAND'); };
const row = (x: unknown): Row => x && typeof x === 'object' && !Array.isArray(x) ? x as Row : fail();
const text = (x: unknown, max: number): string => typeof x === 'string' && x.length > 0 && x.length <= max ? x : fail();
const plain = (x: unknown, max: number): string => {
  const value = text(x, max);
  return value.trim() === value && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) ? value : fail();
};
const texts = (x: unknown, max: number) => Object.fromEntries(Object.entries(row(x)).map(([k, v]) => [k, plain(v, max)]));
/** A single line that ends as the agent said it must, with something before the ending. */
export const fitsEnding = (value: string, ending = ''): boolean => {
  try { return plain(value, 500).endsWith(ending) && value.length > ending.length; } catch { return false; }
};
export const MAX_COMMAND_BYTES = 256 * 1024;

export function readCommand(raw: unknown): FlowCommand {
  const c = row(raw);
  const step = text(c.step, 64);
  if (c.do === 'fetch') {
    const save = texts(c.save, 128);
    // Without a name, a person who says no could not find the new credential at the provider.
    if ((Object.keys(save).length > 0) !== (c.made !== undefined)) throw new FlowRuntimeError('CREDENTIAL_NAME_REQUIRED');
    return { do: 'fetch', step, url: text(c.url, 4000), method: text(c.method, 10), save, again: c.again === true,
      ...(c.body === undefined ? {} : { body: text(c.body, 65_536) }), ...(c.made === undefined ? {} : { made: plain(c.made, 128) }) };
  }
  if (c.do === 'ask') {
    const options = Array.isArray(c.options) && c.options.length > 0 && c.options.length <= 100 ? c.options as readonly unknown[] : fail();
    const read = options.map(option => ({ value: plain(row(option).value, 500), label: plain(row(option).label, 200) }));
    if (new Set(read.map(o => o.value)).size !== read.length) return fail();
    return { do: 'ask', step, question: plain(c.question, 500), options: read };
  }
  if (c.do !== 'save') return fail();
  const values = texts(c.values, 500);
  const endings = texts(c.endings ?? {}, 500);
  return Object.entries(endings).every(([name, ending]) => Object.hasOwn(values, name) && fitsEnding(values[name], ending))
    ? { do: 'save', step, values, endings, code: text(c.code, 100_000) } : fail();
}
