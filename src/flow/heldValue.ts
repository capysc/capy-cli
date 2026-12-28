/**
 * A new credential, or a value the person gave in Keep, encrypted on this computer between the moment the provider makes it and the person's answer.
 * It belongs to the flow that made it and goes when that flow ends.
 * An exclusive "requested" mark is written before the provider is asked, so a run that stops in between can never
 * ask again without someone saying so.
 */
import { hkdfSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readLocalRoot } from '../config/globalConfig';
import { Encryptor } from '../crypto/encryptor';
import { heldFolder } from './record';
import { readSavedKey, type KeyCard, type SavedKey } from './savedKey';

/**
 * `created` says whether this flow made it. It is a fact of its own, so nothing else can make an existing key look new.
 * `made` is what a new one is called at the provider, so a person can find it there.
 */
export type HeldValue = Readonly<{ value: string; created: boolean; made?: string; source: string;
  /** Set when the person gave the value in Keep. Nothing was made at a provider. */
  entered?: 'typed' | 'existing';
  /** Set when it was copied from a key the organization saved. */
  savedKey?: SavedKey; card?: KeyCard }>;
export enum HoldRefusal {
  /** A credential may already exist at the provider, and Capy doesn't have it. */
  Unconfirmed = 'CREDENTIAL_UNCONFIRMED',
  NoKey = 'NOT_SIGNED_IN',
}
export class HoldRefused extends Error {
  constructor(readonly code: HoldRefusal) { super(code); this.name = 'HoldRefused'; }
}
const refuse = (code: HoldRefusal): never => { throw new HoldRefused(code); };

const isHeld = (x: unknown): x is HeldValue => !!x && typeof x === 'object' &&
  'value' in x && typeof x.value === 'string' && 'source' in x && typeof x.source === 'string' &&
  'created' in x && typeof x.created === 'boolean' && (!('made' in x) || typeof x.made === 'string') &&
  (!('savedKey' in x) || readSavedKey(x.savedKey) !== null);

export function heldValue({ owner, organization }: Readonly<{ owner: string; organization: string }>, flow: string, variable: string) {
  const root = readLocalRoot(organization, owner) ?? refuse(HoldRefusal.NoKey);
  const context = JSON.stringify(['capy.flow.held.v2', owner, organization, flow, variable]);
  const key = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), context, 32)).toString('base64');
  const dir = heldFolder(flow);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const file = join(dir, variable);
  const requested = file + '.requested';
  const open = (path: string): unknown => {
    try { return JSON.parse(Encryptor.decrypt(readFileSync(path, 'utf8'), key)); } catch { return null; }
  };
  const seal = (path: string, value: unknown) =>
    writeFileSync(path, Encryptor.encrypt(JSON.stringify(value), key), { flag: 'wx', mode: 0o600, flush: true });
  const kept = () => { const held = open(file); return isHeld(held) ? held : null; };
  const asked = () => existsSync(file) || existsSync(requested);
  const read = (): HeldValue | null => kept() ?? (asked() ? refuse(HoldRefusal.Unconfirmed) : null);
  return {
    read,
    /** What a credential that may exist at the provider would be called there, or null when there is no doubt. */
    unconfirmed: (): string | null => {
      if (!asked() || kept()) return null;
      const made = open(requested);
      return typeof made === 'string' ? made : variable;
    },
    /** Call right before the provider is asked. Fails if anyone already asked. */
    request: (made: string) => seal(requested, made),
    hold: (held: HeldValue) => seal(file, held),
    /** The value was saved or declined, or the provider refused to make it. */
    forget: () => [file, requested].forEach(path => rmSync(path, { force: true })),
  };
}
