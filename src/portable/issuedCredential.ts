import { createHash, hkdfSync } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGlobalCapyDir, readLocalRoot } from '../config/globalConfig';
import { Encryptor } from '../crypto/encryptor';
import { CredentialStorageFailure } from './discoveryFailure';
import { rejectedIssue, UnconfirmedIssue } from './providerFailure';
import type { Scope } from './localTool';
import type { Source } from './configuration';

const refuse = (): never => { throw Error('ISSUANCE_RECONCILIATION_REQUIRED'); };

// An exclusive intent survives timeout, invalid replies and interrupted saves.
// Never replay an ambiguous creation. The credential itself is sealed separately.
export function issuedCredential(scope: Scope, source: Source, field: string, replaceHash?: string) {
  const { owner, organization, project, branch } = scope.binding;
  const mapping = scope.fields.find(m => m.field === field);
  const root = readLocalRoot(organization, owner);
  if (!mapping || !root) return refuse();
  // A replacement is a new operation for the exact version being replaced.
  // Reopening that operation must reuse the sealed result or stop on uncertainty.
  const replacement = scope.mode === 'edit' && scope.fields.length === 1 &&
    typeof replaceHash === 'string' && /^[a-f0-9]{16}$/.test(replaceHash);
  if (!replacement && (scope.mode !== 'add' || replaceHash !== undefined)) return refuse();
  const context = JSON.stringify(['capy.runner.issued.v1', owner, organization, project, branch,
    scope.id, scope.version, scope.hash, source.account_id, source.id, field, mapping.variable,
    ...(replacement ? ['replace', replaceHash] : [])]);
  const digest = createHash('sha256').update(context).digest('hex');
  const key = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), context, 32)).toString('base64');
  const dir = join(getGlobalCapyDir(), 'issued-credentials');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || realpathSync(dir) !== dir || stat.uid !== process.getuid?.() || (stat.mode & 0o077))
    return refuse();
  const file = join(dir, digest);
  const intent = file + '.requested';
  const read = (): string | null => {
    if (!existsSync(file)) {
      if (existsSync(intent)) throw new UnconfirmedIssue(() => existsSync(file) && read() !== null);
      return null;
    }
    const info = lstatSync(file);
    if (!info.isFile() || info.uid !== stat.uid || (info.mode & 0o077) || info.nlink !== 1 ||
        info.size > 65536 || !existsSync(intent)) return refuse();
    return Encryptor.decrypt(readFileSync(file, 'utf8'), key) || refuse();
  };
  const create = async (send: () => Promise<string>) => {
    if (read() !== null) return refuse();
    writeFileSync(intent, 'requested', { flag: 'wx', mode: 0o600, flush: true });
    const receive = async () => {
      const value = await send();
      if (!value || /[\r\n\0]/.test(value)) return refuse();
      return value;
    };
    const value = await receive().catch((error: unknown): never => {
      if (rejectedIssue(error) && !existsSync(file)) {
        unlinkSync(intent);
        throw error;
      }
      // A timeout or malformed success leaves the provider outcome uncertain.
      throw new UnconfirmedIssue(() => existsSync(file) && read() !== null);
    });
    try {
      writeFileSync(file, Encryptor.encrypt(value, key), { flag: 'wx', mode: 0o600, flush: true });
      return read() === value ? value : refuse();
    } catch {
      // The provider already confirmed issuance. Keep the exclusive intent.
      throw new CredentialStorageFailure('CREDENTIAL_ISSUED_NOT_STORED');
    }
  };
  return { read, create };
}
