import { scrub } from '../utils/scrub';
import { readFind, type Find } from './commands';

export type FlowStep = Readonly<{ id: string; title: string }>;
export type FlowPlan = Readonly<{
  version: 2;
  action: 'add' | 'edit';
  /** The one connector this flow works with. Null when no provider is involved and the person gives every value. */
  connector: Readonly<{ id: string; version: number }> | null;
  /** Every variable the flow may save. The person approves these names. */
  save: readonly string[];
  /** The agent's own steps. Capy never adds, rewords or interprets one. */
  steps: readonly FlowStep[];
  /** Where a person finds a variable's value if they set it manually. */
  find?: Readonly<Record<string, Find>>;
}>;
export enum PlanIssue {
  DuplicateMember = 'DUPLICATE_PLAN_MEMBER',
  Shape = 'INVALID_PLAN',
  Version = 'UNSUPPORTED_PLAN_VERSION',
  Connector = 'INVALID_CONNECTOR',
  Variables = 'INVALID_VARIABLES',
  Steps = 'INVALID_STEPS',
  Find = 'INVALID_PLAN_FIND',
}
export class PlanRefused extends Error {
  constructor(readonly code: PlanIssue) { super(code); this.name = 'PlanRefused'; }
}
const refuse = (code: PlanIssue): never => { throw new PlanRefused(code); };

type Row = Readonly<Record<string, unknown>>;
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const only = (x: Row, keys: readonly string[]) => Object.keys(x).every(k => keys.includes(k));
const distinct = (xs: readonly string[]) => new Set(xs).size === xs.length;

/** A repeated JSON name would silently disappear, so count the names before and after parsing. */
export function parsePlanText(text: string): unknown {
  const value: unknown = (() => { try { return JSON.parse(text); } catch { return refuse(PlanIssue.Shape); } })();
  const members = (json: string) => Array.from(json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)).filter(match => match[1]).length;
  return members(text) === members(JSON.stringify(value)) ? value : refuse(PlanIssue.DuplicateMember);
}

// Titles are shown to a person beside Capy's own controls, so they stay plain: no links, ids, secrets or control characters.
const plainTitle = (x: unknown): x is string => typeof x === 'string' && !!x && x.length <= 200 && x === x.trim() &&
  scrub(x) === x && !/https?:\/\/|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[\p{C}\p{Zl}\p{Zp}]/iu.test(x);
const isStep = (x: unknown): x is FlowStep => row(x) && only(x, ['id', 'title']) &&
  typeof x.id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(x.id) && scrub(x.id) === x.id && plainTitle(x.title);

function readName(x: unknown): NonNullable<FlowPlan['connector']> {
  if (!row(x) || !only(x, ['id', 'version']) || typeof x.id !== 'string' || !/^[a-z][a-z0-9_-]{0,62}$/.test(x.id) ||
      typeof x.version !== 'number' || !Number.isSafeInteger(x.version) || x.version < 1) return refuse(PlanIssue.Connector);
  return Object.freeze({ id: x.id, version: x.version });
}

function readPages(raw: unknown, save: readonly string[]): NonNullable<FlowPlan['find']> {
  const entries = row(raw) ? Object.entries(raw) : refuse(PlanIssue.Find);
  return Object.freeze(Object.fromEntries(entries.map(([name, place]) => {
    if (!save.includes(name) || !row(place) || !only(place, ['page', 'line'])) return refuse(PlanIssue.Find);
    try { return [name, Object.freeze(readFind(place.page, place.line))]; } catch { return refuse(PlanIssue.Find); }
  })));
}

export function readPlan(raw: unknown): FlowPlan {
  if (!row(raw) || !only(raw, ['version', 'action', 'connector', 'save', 'steps', 'find'])) return refuse(PlanIssue.Shape);
  const { version, action, connector, save, steps, find } = raw;
  if (version !== 2) return refuse(PlanIssue.Version);
  if (action !== 'add' && action !== 'edit') return refuse(PlanIssue.Shape);
  const named = connector === null ? null : readName(connector);
  if (!Array.isArray(save) || !save.length || save.length > 12 ||
      !save.every((v): v is string => typeof v === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(v)) || !distinct(save))
    return refuse(PlanIssue.Variables);
  if (!Array.isArray(steps) || !steps.length || steps.length > 32 || !steps.every(isStep) || !distinct(steps.map(s => s.id)))
    return refuse(PlanIssue.Steps);
  return Object.freeze({ version, action, connector: named, save: Object.freeze([...save]),
    steps: Object.freeze(steps.map(({ id, title }) => Object.freeze({ id, title }))),
    ...(find === undefined ? {} : { find: readPages(find, save) }) });
}
