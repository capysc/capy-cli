/**
 * A new credential, encrypted on this computer between the moment the provider makes it and the person's answer.
 * An exclusive "requested" mark is written before the provider is asked, so a run that stops in between can never
 * ask again without someone saying so.
 */
import { createHash, hkdfSync } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGlobalCapyDir, readLocalRoot } from '../config/globalConfig';
import { Encryptor } from '../crypto/encryptor';

export type Destination = Readonly<{ owner: string; organization: string; project: string; branch: string }>;
/** `made` is what the credential is called at the provider, so a person can find it there. */
export type HeldValue = Readonly<{ value: string; made: string; source: string }>;
export enum HoldRefusal {
  /** A credential may already exist at the provider, and Capy doesn't have it. */
  Unconfirmed = 'CREDENTIAL_UNCONFIRMED',
  Unsafe = 'UNSAFE_FLOW_DIRECTORY',
  NoKey = 'NOT_SIGNED_IN',
}
export class HoldRefused extends Error {
  constructor(readonly code: HoldRefusal) { super(code); this.name = 'HoldRefused'; }
}
const refuse = (code: HoldRefusal): never => { throw new HoldRefused(code); };

const isHeld = (x: unknown): x is HeldValue => !!x && typeof x === 'object' &&
  ['value', 'made', 'source'].every(k => typeof (x as Readonly<Record<string, unknown>>)[k] === 'string');

export function heldValue({ owner, organization, project, branch }: Destination, connector: string, variable: string) {
  const root = readLocalRoot(organization, owner) ?? refuse(HoldRefusal.NoKey);
  const context = JSON.stringify(['capy.flow.held.v1', owner, organization, project, branch, connector, variable]);
  const key = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), context, 32)).toString('base64');
  const dir = join(getGlobalCapyDir(), 'held-values');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const info = lstatSync(dir);
  if (!info.isDirectory() || realpathSync(dir) !== join(realpathSync(getGlobalCapyDir()), 'held-values') ||
      info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return refuse(HoldRefusal.Unsafe);
  const file = join(dir, createHash('sha256').update(context).digest('hex'));
  const requested = file + '.requested';
  const read = (): HeldValue | null => {
    if (!existsSync(file)) return existsSync(requested) ? refuse(HoldRefusal.Unconfirmed) : null;
    const held: unknown = (() => {
      try { return JSON.parse(Encryptor.decrypt(readFileSync(file, 'utf8'), key)); } catch { return null; }
    })();
    return isHeld(held) ? held : refuse(HoldRefusal.Unconfirmed);
  };
  return {
    read,
    /** Call right before the provider is asked. Fails if anyone already asked. */
    request: () => writeFileSync(requested, '', { flag: 'wx', mode: 0o600, flush: true }),
    hold: (held: HeldValue) => writeFileSync(file, Encryptor.encrypt(JSON.stringify(held), key), { flag: 'wx', mode: 0o600, flush: true }),
    /** The value was saved or declined, or the provider refused to make it. */
    forget: () => [file, requested].forEach(path => rmSync(path, { force: true })),
  };
}
