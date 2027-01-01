/**
 * What travels inside the records of a Keep conversation (capy.conv.c.v1, CAP-921, spec 3m). The service sees each
 * record's direction, number, ack, a coarse kind and its padded length. Everything else is sealed.
 *
 * Kinds on the wire, and what their sealed bodies hold:
 *   - p2c 1 `hello` (hello key): `{ v, unlock, protection, tag }`. The CLI checks `tag` (helloTag) before using any field.
 *   - c2p 1 `cli-hello`, ack 1: `{ v, tag, about? }` (cliTag; `about` is the agent's `{ title?, description? }`, plain text). The page checks it before showing anything the CLI sent.
 *   - c2p `turn`: `{ v, turn }`, one turn: a question, a goal, a note or a display.
 *   - p2c `answer`: `{ v, turn, values }` or `{ v, turn, yes }`, naming the question it answers.
 *   - c2p `output` (CAP-930): `{ v, run, seq, stream, text }`, what one `capy` run wrote to stdout or stderr, scrubbed
 *     (see outputStream.ts). Keep shows it read-only and never answers it. `run` numbers the run; `seq` counts records.
 *   - `end`, either side: `{ v, outcome, code?, summary? }`.
 *
 * Records carry no `name` (it would be visible to the service): it is always empty.
 *
 * Rules the page must keep too (increment 4 implements them against this file):
 *   - Context: `projectId` is '' when there is none; `purpose` is 'setup', 'add' or 'edit';
 *     `transportId` is this device's, as `GET /flows/:id/conversation` returns it.
 *   - Padding: both sides pad the plaintext with spaces to a multiple of PAD_BLOCK.
 *   - Answers: every field of the question must be present, including ones with a default, and nothing else. A value
 *     is one of the field's option values, or, when the field has no options or has `other: true`, matches its
 *     `pattern` (Unicode regex). At most 4,096 characters each. The record's ack must be at least the question
 *     record's number (MUST 6), or the answer is counted and ignored. A question id is `q-<its record number>`.
 *   - Only the latest question is open: a new question turn withdraws the one before it. An answer that does not fit
 *     is followed by a `display` turn saying so, then the question again.
 *   - `display` is plain text, shown as is. A `note` is the agent's plain text (see cleanNote): the page labels it as
 *     written by the agent, never shows it beside a secret field, and never renders it as markup.
 *   - A goal turn carries the whole goal list each time. Statuses: pending, started, succeeded, skipped, failed,
 *     cancelled.
 *   - End: the page's `outcome` is `cancelled` when the person stops, `failed` on an error. The CLI chooses what the
 *     agent is told from the outcome alone, never from the page's `code`. The CLI's end carries `summary`
 *     (org, project, branch, setup, discovery, and `setup_summary` when the record has room; CAP-968), names and ids
 *     only.
 *   - A p2c kind the CLI does not know is counted and ignored. Setup's Discover step is a `confirm`,
 *     answered with `yes`.
 */
import type { ElicitationConfirm, ElicitationField, ElicitationForm } from '../ui/elicitation';

/** The variable names Keep accepts in a turn. */
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const PROTOCOL_VERSION = 1;
export const MAX_NOTE_CHARS = 2_000;
/** Plaintext is padded up to a multiple of this, so a record's length says little about what it holds. */
export const PAD_BLOCK = 256;

export type Unlock = 'fresh' | 'remembered';
export type Protection = 'passkey' | 'passphrase';
export type GoalStatus = 'pending' | 'started' | 'succeeded' | 'skipped' | 'failed' | 'cancelled';
export type Outcome = 'succeeded' | 'cancelled' | 'failed';

export interface Goal {
  readonly id: string;
  readonly name: string;
  readonly status: GoalStatus;
  /** Names, counts and ids only. Never a value. */
  readonly result?: Readonly<Record<string, unknown>>;
  readonly code?: string;
  /** CAP-969: the line Keep shows while this goal is under way (discovery), in the CLI's words. Never a value. */
  readonly working?: string;
  /** The last request on this goal was refused or failed at the provider. */
  readonly refused?: true;
}

/** A question as Keep shows it: the CLI's own elicitation, without the command an agent would run. */
export type QuestionElicitation = Omit<ElicitationForm, 'answer'> | ConfirmElicitation;

/** A confirm with the CLI's own button labels; Keep says Yes and No without them, and answers `{ yes }`. */
export type ConfirmElicitation = Omit<ElicitationConfirm, 'answer' | 'display'> & { readonly display?: string; readonly approve?: string; readonly decline?: string };

/** What setup's Discover step found in the folder, before anything is saved. Names and catalog ids only, never a value. */
export interface DiscoveryRow { readonly id: string; readonly label: string; readonly names?: readonly string[] }
export interface Discovered {
  readonly folder: string;
  /** The origin as `owner/name`, or null when the folder has none. */
  readonly repo: string | null;
  readonly services: readonly DiscoveryRow[];
  readonly deployments: readonly DiscoveryRow[];
}

export type Turn =
  | { readonly kind: 'question'; readonly id: string; readonly goal: string; readonly secret: false; readonly elicitation: QuestionElicitation }
  | { readonly kind: 'goal'; readonly flowContract?: 1; readonly flowPlan?: import('../flow/plan').FlowPlan; readonly goal: Goal; readonly goals: readonly Goal[] }
  | { readonly kind: 'note'; readonly id: string; readonly text: string }
  | { readonly kind: 'display'; readonly id: string; readonly display: string }
  | { readonly kind: 'discovery'; readonly id: string; readonly goal: string; readonly discovery: Discovered };

export interface HelloBody { readonly v: 1; readonly unlock: Unlock; readonly protection: Protection; readonly tag: string }
export interface CliHelloBody { readonly v: 1; readonly tag: string }
export interface TurnBody { readonly v: 1; readonly turn: Turn }
/** Where a value already in Capy lives. Never the value. */
export type SavedPick = Readonly<{ project_id: string; branch: string; name: string; value_hash: string }>;
export type AnswerBody =
  | { readonly v: 1; readonly turn: string; readonly values: Readonly<Record<string, string>>; readonly pick?: SavedPick }
  /** `values` holds what the person changed in the agent's suggestions, with an approval only. */
  | { readonly v: 1; readonly turn: string; readonly yes: boolean; readonly values?: Readonly<Record<string, string>> };
export interface EndBody { readonly v: 1; readonly outcome: Outcome; readonly code?: string; readonly summary?: Readonly<Record<string, unknown>> }

export class ConversationProtocolError extends Error {
  constructor() { super('conversation record refused'); this.name = 'ConversationProtocolError'; }
}
const refused = (): never => { throw new ConversationProtocolError(); };

/** UTF-8 JSON, padded with spaces (which JSON ignores) to the next multiple of PAD_BLOCK. */
export function encodeBody(body: unknown): Buffer {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const size = Math.max(PAD_BLOCK, Math.ceil(raw.length / PAD_BLOCK) * PAD_BLOCK);
  return Buffer.concat([raw, Buffer.alloc(size - raw.length, 0x20)]);
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : refused();
const keysOnly = (value: Readonly<Record<string, unknown>>, allowed: readonly string[]): void => {
  if (!Object.keys(value).every((key) => allowed.includes(key))) refused();
};
const decode = (plaintext: Buffer): Readonly<Record<string, unknown>> => {
  try {
    const value = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)));
    if (value.v !== PROTOCOL_VERSION) refused();
    return value;
  } catch (error) {
    if (error instanceof ConversationProtocolError) throw error;
    return refused();
  }
};

// Accept exactly the requested fields on the protected channel. No extra
// values or recipes, and no value in the error or recovery state.
/** Only a location is accepted, never plaintext beside it. */
function savedPick(body: Readonly<Record<string, unknown>>, turn: string, name: string): AnswerBody {
  keysOnly(body, ['v', 'turn', 'values', 'from', 'entered']);
  const from = record(body.from);
  keysOnly(from, [name]);
  const entered = body.entered === undefined ? undefined : record(body.entered);
  if (body.turn !== turn || Object.keys(record(body.values)).length || !Object.hasOwn(from, name) ||
      (entered && (Object.keys(entered).length !== 1 || entered[name] !== 'existing'))) return refused();
  const pick = record(from[name]);
  keysOnly(pick, ['project_id', 'branch', 'name', 'value_hash']);
  const { project_id, branch, name: source, value_hash } = pick;
  if (typeof project_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(project_id) ||
      typeof branch !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,255}$/.test(branch) || branch.includes('..') ||
      typeof source !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]{0,127}$/.test(source) ||
      typeof value_hash !== 'string' || !/^[a-f0-9]{16,64}$/.test(value_hash)) return refused();
  return { v: 1, turn, values: {}, pick: { project_id, branch, name: source, value_hash } };
}

export type DashboardValidator = (turn: string, name: string, value: string) => boolean;
export function decodeDashboardAnswer(plaintext:Buffer,turn:string,asked:string|readonly string[],validate:DashboardValidator):AnswerBody {
  const names = typeof asked === 'string' ? [asked] : asked;
  const body = decode(plaintext);
  if (body.from !== undefined) return names.length === 1 ? savedPick(body, turn, names[0]) : refused();
  // The browser companion sends the same protected value with an agent marker.
  // Its optional recipe is untrusted metadata. Never execute, persist or forward it.
  const agent = names.length === 1 && body.from === undefined &&
    body.entered !== undefined && record(body.entered)[names[0]] === 'agent';
  keysOnly(body, agent ? ['v','turn','values','entered','recipes'] : ['v','turn','values','entered']);
  if (agent && body.recipes !== undefined) keysOnly(record(body.recipes), names);
  const values = record(body.values);
  if (body.turn !== turn || !names.length || new Set(names).size !== names.length ||
      Object.keys(values).length !== names.length) return refused();
  if (body.entered !== undefined) {
    const entered = record(body.entered);
    if (Object.keys(entered).length !== names.length || names.some(name=>entered[name] !== (agent ? 'agent' : 'typed'))) return refused();
  }
  return {v:1,turn,values:Object.fromEntries(names.map(name=>{
    const value=values[name];
    if (!Object.hasOwn(values,name) || typeof value!=='string' || !validate(turn,name,value)) return refused();
    return [name,value] as const;
  }))};
}

export function decodeHello(plaintext: Buffer): HelloBody {
  const value = decode(plaintext);
  keysOnly(value, ['v', 'unlock', 'protection', 'tag']);
  if ((value.unlock !== 'fresh' && value.unlock !== 'remembered') || (value.protection !== 'passkey' && value.protection !== 'passphrase')
    || typeof value.tag !== 'string') refused();
  return value as unknown as HelloBody;
}

/** An answer: which question it names and what it says. It is checked against that question before use. */
export function decodeAnswer(plaintext: Buffer): AnswerBody {
  const value = decode(plaintext);
  if (typeof value.turn !== 'string' || value.turn.length === 0 || value.turn.length > 64) refused();
  if ('yes' in value) {
    keysOnly(value, ['v', 'turn', 'yes', 'values']);
    if (typeof value.yes !== 'boolean') refused();
    if (value.values !== undefined && (value.yes !== true || !Object.values(record(value.values)).every((v) => typeof v === 'string' && v.length <= 4096))) refused();
    return value as unknown as AnswerBody;
  }
  keysOnly(value, ['v', 'turn', 'values']);
  const values = record(value.values);
  if (!Object.values(values).every((v) => typeof v === 'string' && v.length <= 4096)) refused();
  return value as unknown as AnswerBody;
}

export function decodeEnd(plaintext: Buffer): EndBody {
  const value = decode(plaintext);
  keysOnly(value, ['v', 'outcome', 'code', 'summary']);
  if (value.outcome !== 'succeeded' && value.outcome !== 'cancelled' && value.outcome !== 'failed') refused();
  if (value.code !== undefined && (typeof value.code !== 'string' || value.code.length > 64)) refused();
  return { v: 1, outcome: value.outcome as Outcome, ...(typeof value.code === 'string' ? { code: value.code } : {}) };
}

/**
 * The answer's values for a form, checked against the form the CLI sent: every field answered, nothing else, each
 * value one of the field's options (or, with `other`, any value matching its pattern). Refused otherwise.
 */
export function formValues(fields: readonly ElicitationField[], answer: AnswerBody): Readonly<Record<string, string>> {
  if ('yes' in answer) return refused();
  const names = fields.map((field) => field.name);
  if (Object.keys(answer.values).length !== names.length || !names.every((name) => Object.hasOwn(answer.values, name))) refused();
  for (const field of fields) {
    const value = answer.values[field.name]!;
    const listed = field.options?.some((option) => option.value === value) === true;
    const typed = (field.options === undefined || field.other === true) && safeMatch(field.pattern, value);
    if (!listed && !typed) refused();
  }
  return answer.values;
}

const safeMatch = (pattern: string, value: string): boolean => {
  try {
    return new RegExp(pattern, 'u').test(value);
  } catch {
    return false;
  }
};

/** File endings an agent's note may name ("package.json", ".env.local"); any other "word.word" may be a web address. */
const FILE_ENDINGS = new Set(['env', 'local', 'json', 'lock', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'yml', 'yaml', 'toml', 'md', 'txt', 'py', 'rb', 'go', 'rs', 'sh', 'sql', 'xml', 'ini', 'cfg', 'conf']);

/**
 * A note from the agent, as Keep will show it: plain text only. Returns null when nothing is left, or when it could
 * point anywhere. The agent may be steered by whatever it read, so a note must not be able to pose as Keep:
 *   - It is NFKC-normalised (fullwidth letters become plain ones), then every control and format character except a
 *     newline is removed (zero-width, bidi, soft hyphen, BOM, word joiner).
 *   - Markup characters are removed: < > [ ] ( ) { } # * ` ~ | and a leading >.
 *   - It is refused if it holds a scheme ("x:" not followed by a space), "//", "www.", or a dotted name whose ending
 *     is two or more letters and not a file ending (a bare domain). "1.2.3" and "e.g." pass.
 *   - It is cut to MAX_NOTE_CHARS characters.
 * Keep must still show it as plain text, labelled as written by the agent.
 */
export function cleanNote(raw: string): string | null {
  const text = raw
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[<>\[\](){}#*`~|]/g, '')
    .trim();
  if (text.length === 0) return null;
  if (/(?<![\p{L}\p{N}+.-])\p{L}[\p{L}\p{N}+.-]*:(?!\s|$)/u.test(text) || /\/\/|\\\\|www\./iu.test(text)) return null;
  for (const match of text.matchAll(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu)) {
    const ending = match[0].split('.').pop()!.toLowerCase();
    if (ending.length >= 2 && !/^\d+$/.test(ending) && !FILE_ENDINGS.has(ending)) return null;
  }
  return [...text].slice(0, MAX_NOTE_CHARS).join('');
}
