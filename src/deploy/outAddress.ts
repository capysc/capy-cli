/** Where an organization's own server is, for a command that can't ask anyone. Knows no provider. */
import { CapyError } from '../types/index';
import { ownAddressProblem } from './outSend';

/** The organization's saved values. Opening them needs an admin: a failure carries a code. */
export type AddressStore = Readonly<{ get: (name: string) => string | null; set: (name: string, value: string) => Promise<void> }>;

export type AddressNote = Readonly<{ code: 'BASE_URL_NOT_SAVED'; reason: string }> | Readonly<{ code: 'BASE_URL_DIFFERS_FROM_STORED'; stored: string }>;
export type AddressFound =
  | Readonly<{ value: string; saved: boolean; note?: AddressNote }>
  /** `problem` is null when there is no address at all. */
  | Readonly<{ problem: string | null }>;

const codeOf = (error: unknown): string => { if (error instanceof CapyError) return error.code; throw error; };
const plain = (url: string): string => url.trim().replace(/\/+$/, '');

/** The flag, else the one the organization saved, else the one of a target in this folder. A first flag is saved, as when a person sets up a target. */
export async function settleAddress({ savedName, flag, dryRun, openStore, ofTarget }: Readonly<{
  savedName: string;
  flag?: string;
  dryRun: boolean;
  openStore: () => Promise<AddressStore>;
  ofTarget: () => string | undefined;
}>): Promise<AddressFound> {
  const store = await openStore().then(value => ({ value }), (error: unknown) => ({ code: codeOf(error) }));
  const stored = 'value' in store ? store.value.get(savedName) : null;
  const typed = flag?.trim();
  const raw = typed || stored || ofTarget();
  if (!raw) return { problem: null };
  const problem = ownAddressProblem(raw);
  if (problem !== null) return { problem };
  const value = plain(raw);
  if (!typed) return { value, saved: false };
  if (stored) return { value, saved: false, ...(plain(stored) !== value && { note: { code: 'BASE_URL_DIFFERS_FROM_STORED', stored: plain(stored) } }) };
  const notSaved = (reason: string): AddressFound => ({ value, saved: false, note: { code: 'BASE_URL_NOT_SAVED', reason } });
  if (!('value' in store)) return notSaved(store.code);
  if (dryRun) return notSaved('DRY_RUN');
  return store.value.set(savedName, value).then(() => ({ value, saved: true }), (error: unknown) => notSaved(codeOf(error)));
}
