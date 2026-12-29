/** What identifies a provider key a person saved once for the organization. Never its value. */
import { scrub } from '../utils/scrub';
import { KeyEnvironment } from './connector';

/** `environment` is null for a provider that has only one. */
export type SavedKey = Readonly<{ service: string; label: string; environment: KeyEnvironment | null }>;

export const sameKey = (a: SavedKey, b: SavedKey) => a.service === b.service && a.label === b.label && a.environment === b.environment;

/** Who saved a key, by user id, and when. Null for one from before this was recorded. */
export type KeySaved = Readonly<{ by: string; at: string }>;
/** What Keep's card for a saved key is drawn from: the connector's exact text and what was recorded with the key. Never its value. */
export type KeyCard = Readonly<{ artifact: string; hash: string; saved: KeySaved | null }>;

type Row = Readonly<Record<string, unknown>>;
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);

/** The same check as Keep's, which would refuse the whole flow over a record it can't read. */
export function readKeySaved(raw: unknown): KeySaved | null {
  if (!row(raw)) return null;
  const { by, at } = raw;
  return typeof by === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(by) && typeof at === 'string' && at.length <= 40 && !Number.isNaN(Date.parse(at)) ? { by, at } : null;
}

/** Null when it isn't one. The label is limited to what makes a distinct entry name. */
export function readSavedKey(raw: unknown): SavedKey | null {
  if (!row(raw) || !Object.keys(raw).every(k => ['service', 'label', 'environment'].includes(k))) return null;
  const { service, label } = raw;
  const environment = raw.environment === null ? null : Object.values(KeyEnvironment).find(e => e === raw.environment);
  return environment !== undefined && typeof service === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(service) &&
    typeof label === 'string' && label.length <= 60 && /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/.test(label) && scrub(label) === label
    ? Object.freeze({ service, label, environment }) : null;
}
