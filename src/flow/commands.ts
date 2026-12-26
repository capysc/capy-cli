import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { scrub } from '../utils/scrub';

/** What an agent can ask a running flow to do. Checked here because it arrives over a socket. */
export type Fetch = Readonly<{ do: 'fetch'; step: string; url: string; method: string; body?: string;
  save: Readonly<Record<string, string>>; made?: string; again: boolean }>;
export type Ask = Readonly<{ do: 'ask'; step: string; question: string; options: readonly Readonly<{ value: string; label: string }>[] }>;
export type Save = Readonly<{ do: 'save'; step: string; values: Readonly<Record<string, string>>;
  /** Text a value has to keep at its end if the person changes it. */
  endings: Readonly<Record<string, string>>; code: string }>;
/** Where a person would get a value. */
export type Find = Readonly<{ url: string; line?: string }>;
/** Asks the person to type a value, or pick one already in Capy. */
export type Enter = Readonly<{ do: 'enter'; step: string; variable: string; service?: string; find?: Find }>;
export type FlowCommand = Fetch | Ask | Save | Enter;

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
/** Shown to the person beside a link to the page, so it is held to what Keep accepts. */
export function readFind(url: unknown, line: unknown): Find {
  const page = plain(url, 2048);
  const parsed = (() => { try { return new URL(page); } catch { return fail(); } })();
  const where = line === undefined ? undefined : plain(line, 300);
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password || scrub(page) !== page || (where && scrub(where) !== where)) return fail();
  return { url: page, ...(where === undefined ? {} : { line: where }) };
}
function readEnter(step: string, { variable, service, page, line }: Row): Enter {
  if (service !== undefined && (typeof service !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(service))) return fail();
  if (page === undefined && line !== undefined) return fail();
  return { do: 'enter', step, variable: text(variable, 128), ...(service === undefined ? {} : { service }),
    ...(page === undefined ? {} : { find: readFind(page, line) }) };
}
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
  if (c.do === 'enter') return readEnter(step, c);
  if (c.do !== 'save') return fail();
  const values = texts(c.values, 500);
  const endings = texts(c.endings ?? {}, 500);
  return Object.entries(endings).every(([name, ending]) => Object.hasOwn(values, name) && fitsEnding(values[name], ending))
    ? { do: 'save', step, values, endings, code: text(c.code, 100_000) } : fail();
}
