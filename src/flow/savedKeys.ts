/**
 * Provider keys a person saved once, so a flow can copy one into a project without another paste.
 * Kept in the organization's system store, which the service opens only for owners and admins.
 */
import { openSystemStore, type SystemStoreHandle } from '../system/systemStore';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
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
    list: async () => {
      const from = await store();
      // A reference belongs to capy connect, and following a broken one throws.
      return from.listNames().filter(({ referencesName }) => !referencesName).flatMap(({ name }) => open(from.get(name))?.key ?? []);
    },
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
