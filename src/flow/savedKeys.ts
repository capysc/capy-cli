/**
 * Provider keys a person saved once, so a flow can copy one into a project without another paste.
 * Kept in the organization's system store, which the service opens only for owners and admins.
 */
import inquirer from 'inquirer';
import { openSystemStore, type SystemStoreHandle } from '../system/systemStore';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { CapyError, ERROR_CODES } from '../types/index';
import { readKeySaved, readSavedKey, type KeySaved, type SavedKey } from './savedKey';

type Entry = Readonly<{ key: SavedKey; value: string; saved: KeySaved | null }>;
export type SavedKeys = Readonly<{
  list: () => Promise<readonly SavedKey[]>;
  read: (service: string, label: string) => Promise<Entry>;
  /** Refuses to add a key that exists, or replace one that doesn't. Answers who saved the one being replaced. */
  check: (key: SavedKey, action: 'add' | 'edit') => Promise<KeySaved | null>;
  save: (key: SavedKey, value: string, action: 'add' | 'edit') => Promise<KeySaved>;
}>;
type Store = Pick<SystemStoreHandle, 'listNames' | 'get' | 'set' | 'userId'>;

type Row = Readonly<Record<string, unknown>>;
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const fail = (code: string): never => { throw new FlowRuntimeError(code); };

const entryName = ({ service, label }: Pick<SavedKey, 'service' | 'label'>) =>
  '_CONNECTOR_' + service.replace(/[^a-z0-9]/g, '').toUpperCase() + '_KEY_' + label.replaceAll(' ', '_').toUpperCase();

/** Null for anything else the store holds, such as a credential of capy connect. */
function open(text: string | null): Entry | null {
  const entry: unknown = (() => { try { return JSON.parse(text ?? ''); } catch { return null; } })();
  if (!row(entry) || entry.savedKey !== 1 || typeof entry.value !== 'string') return null;
  const key = readSavedKey(entry.key);
  return key && { key, value: entry.value, saved: readKeySaved(entry.saved) };
}

const entriesIn = (from: Pick<Store, 'listNames' | 'get'>): readonly Entry[] =>
  // A reference belongs to capy connect, and following a broken one throws.
  from.listNames().filter(({ referencesName }) => !referencesName).flatMap(({ name }) => open(from.get(name)) ?? []);

/**
 * Picks a key that was saved for a service, or null when there is none. With several the person says which, by label.
 * `label`: the person named one, so nothing is asked.
 * `always`: the key decides what a person gets to see, so even the only one is theirs to choose. Otherwise the only one is used and named.
 */
export function keyPicker(from: Pick<Store, 'listNames' | 'get'>, service: string, { canAsk, always, label }: Readonly<{ canAsk: boolean; always: boolean; label?: string }>): (() => Promise<string>) | null {
  const found = entriesIn(from).filter(({ key }) => key.service === service);
  if (found.length === 0 && label === undefined) return null;
  return async () => {
    const names = found.map(({ key }) => key.environment ? `${key.label} (${key.environment})` : key.label);
    // COPY-FLAG: minimal neutral wording, here and below.
    if (label !== undefined) {
      const named = found.find(({ key }) => key.label === label);
      // A real key can end up here by mistake, so what was typed is never repeated.
      if (!named) throw new CapyError(`--key names no saved ${service} key${names.length ? `. Saved: ${names.join(', ')}` : ''}`, ERROR_CODES.SAVED_KEY_NOT_FOUND, { labels: found.map(({ key }) => key.label) });
      return named.value;
    }
    if (found.length === 1 && !always) {
      console.error(`  Using the ${service} key ${names[0]}`);
      return found[0].value;
    }
    const labels = found.map(({ key }) => key.label);
    if (!canAsk) throw new CapyError(`someone has to choose which ${service} key to use: ${names.join(', ')}`, ERROR_CODES.SAVED_KEY_CHOICE_REQUIRED, { labels });
    const { answer } = await inquirer.prompt([{ type: 'list', name: 'answer', message: `Which ${service} key:`, choices: names.map((name, value) => ({ name, value })) }]);
    return found[answer as number].value;
  };
}

export function savedKeys(store: () => Promise<Store>): SavedKeys {
  const at = (from: Store, key: Pick<SavedKey, 'service' | 'label'>) => {
    const found = open(from.get(entryName(key)));
    // Two service ids, or two labels that differ only in capitals, can share an entry name.
    return found?.key.service === key.service && found.key.label === key.label ? found : null;
  };
  const allowed = (from: Store, key: SavedKey, action: 'add' | 'edit') => {
    if (action === 'add') return from.get(entryName(key)) === null || fail('SAVED_KEY_EXISTS');
    // A live key must never take the place of a sandbox one under the same name.
    return at(from, key)?.key.environment === key.environment || fail('SAVED_KEY_NOT_FOUND');
  };
  return {
    list: async () => entriesIn(await store()).map(({ key }) => key),
    read: async (service, label) => at(await store(), { service, label }) ?? fail('SAVED_KEY_NOT_FOUND'),
    check: async (key, action) => {
      const from = await store();
      allowed(from, key, action);
      return at(from, key)?.saved ?? null;
    },
    save: async (key, value, action) => {
      const into = await store();
      allowed(into, key, action);
      const saved = { by: into.userId, at: new Date().toISOString() };
      await into.set(entryName(key), JSON.stringify({ savedKey: 1, key, value, saved }));
      return saved;
    },
  };
}

/** Opens the store afresh each time, so another admin's change is seen. */
export const organizationKeys = ({ organization, owner }: Readonly<{ organization: string; owner: string }>, apiUrl: string): SavedKeys => savedKeys(async () => {
  const store = await openSystemStore({ orgId: organization, apiUrl, devMode: true });
  // Another person may be signed in on this computer too.
  return store.userId === owner ? store : fail('PROJECT_CHANGED');
});
