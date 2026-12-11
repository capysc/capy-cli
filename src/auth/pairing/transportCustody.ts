import { CapyError, ERROR_CODES } from '../../types/index';
import type { PairingEntry } from '../../crypto/pairingPayload';
import { decryptBoundMasterKey, masterKeyAAD } from '../../crypto/keyManager';
import { deriveLocalInnerKey } from '../../crypto/localKeyRoot';

export interface TransportCustodyOperations {
  readonly unwrap: (orgId: string, ciphertext: string, transportId: string, deviceId?: string) => Promise<string>;
  readonly wrap: (orgId: string, innerCiphertext: string) => Promise<string>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * CAP-1063: what the service said at pickup about the key file this pairing must carry.
 *   transport: any key file the old rules accept (also every service from before CAP-1063, which says nothing).
 *   device:    only a key file bound to exactly `deviceId`; anything else is refused, never rewrapped for the org.
 */
export type RequiredKeyBinding = Readonly<{ kind: 'transport' }> | Readonly<{ kind: 'device'; deviceId: string }> | Readonly<{ kind: 'invalid' }>;

/** Decodes pickup's `key_binding` and `device_id`. A 'device' answer without a valid device id is invalid, not 'transport'. */
export function requiredKeyBindingOf(keyBinding: unknown, deviceId: unknown): RequiredKeyBinding {
  if (keyBinding === undefined || keyBinding === 'transport') return { kind: 'transport' };
  if (keyBinding === 'device' && typeof deviceId === 'string' && UUID.test(deviceId)) return { kind: 'device', deviceId: deviceId.toLowerCase() };
  return { kind: 'invalid' };
}
const invalid = (): never => { throw new CapyError('The selected Transport custody could not be verified.', ERROR_CODES.DECRYPT_KEY_MISMATCH); };

/** Convert a current Transport's outer binding into the existing installation format.
 * The same K_local and inner ciphertext are retained; the master key never leaves the CLI.
 * Legacy file payloads are returned byte-for-byte, without a storage migration.
 * CAP-1063: a device-bound key file (it names `device_id`) is verified and installed as it is, so it keeps opening
 * only for this device: revoking the device in Keep stops it, while the Transport and other devices keep working.
 */
export async function prepareTransportCustody(
  entry: Readonly<PairingEntry> & Readonly<{ transport_id?: unknown }>,
  operations: TransportCustodyOperations,
  required: RequiredKeyBinding = { kind: 'transport' },
): Promise<Readonly<PairingEntry>> {
  if (required.kind === 'invalid') return invalid();
  const keyFile: unknown = (() => { try { return JSON.parse(entry.key_enc); } catch { return null; } })();
  const record = keyFile && typeof keyFile === 'object' && !Array.isArray(keyFile) ? keyFile as Readonly<Record<string, unknown>> : null;
  if (!record || !Object.hasOwn(record, 'transport_id')) {
    if (entry.transport_id !== undefined || required.kind === 'device') return invalid();
    return entry;
  }
  const transportId = record.transport_id;
  if (typeof transportId !== 'string' || !UUID.test(transportId) || record.version !== '2.0'
    || record.wrapping_method !== 'local_root' || record.org_id !== entry.org_id
    || typeof record.encrypted_master_key !== 'string' || record.encrypted_master_key.length === 0
    || (entry.transport_id !== undefined && entry.transport_id !== transportId)) return invalid();
  const deviceId = Object.hasOwn(record, 'device_id') ? record.device_id : undefined;
  if (deviceId !== undefined && (typeof deviceId !== 'string' || !UUID.test(deviceId))) return invalid();
  // A pairing that asked for a device-bound key file installs only one bound to the device the service named.
  if (required.kind === 'device' && (typeof deviceId !== 'string' || deviceId.toLowerCase() !== required.deviceId)) return invalid();
  const local = Buffer.from(entry.k_local, 'base64url');
  if (local.length !== 32 || local.toString('base64url') !== entry.k_local) return invalid();
  const inner = await operations.unwrap(entry.org_id, record.encrypted_master_key, transportId, deviceId);
  const verified = (() => {
    try { return decryptBoundMasterKey(inner, deriveLocalInnerKey(local), masterKeyAAD(entry.user_id, entry.org_id)).length === 32; }
    catch { return false; }
  })();
  if (!verified) return invalid();
  if (deviceId !== undefined) {
    return { org_id: entry.org_id, user_id: entry.user_id, k_local: entry.k_local, transport_id: transportId, key_enc: entry.key_enc };
  }
  const outer = await operations.wrap(entry.org_id, inner);
  if (typeof outer !== 'string' || outer.length === 0) return invalid();
  const installedFile = Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'transport_id'));
  // key.enc is rewrapped for this machine, so it no longer names the Transport; which Transport it came from is kept
  // beside it instead (transport.json), for the Keep conversation's proof of K_local.
  return { org_id: entry.org_id, user_id: entry.user_id, k_local: entry.k_local, transport_id: transportId,
    key_enc: JSON.stringify({ ...installedFile, encrypted_master_key: outer }, null, 2) };
}
