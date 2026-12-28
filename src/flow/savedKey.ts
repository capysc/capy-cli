/** What identifies a provider key a person saved once for the organization. Never its value. */
import { scrub } from '../utils/scrub';
import { KeyEnvironment } from './connector';

/** `environment` is null for a provider that has only one. */
export type SavedKey = Readonly<{ service: string; label: string; environment: KeyEnvironment | null }>;

type Row = Readonly<Record<string, unknown>>;
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);

/** Null when it isn't one. The label is limited to what makes a distinct entry name. */
export function readSavedKey(raw: unknown): SavedKey | null {
  if (!row(raw) || !Object.keys(raw).every(k => ['service', 'label', 'environment'].includes(k))) return null;
  const { service, label } = raw;
  const environment = raw.environment === null ? null : Object.values(KeyEnvironment).find(e => e === raw.environment);
  return environment !== undefined && typeof service === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(service) &&
    typeof label === 'string' && label.length <= 60 && /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/.test(label) && scrub(label) === label
    ? Object.freeze({ service, label, environment }) : null;
}
