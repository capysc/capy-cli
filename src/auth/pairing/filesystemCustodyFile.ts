import { FlowRuntimeError } from '../../errors/flowRuntimeError';

export interface FilesystemCustodyFile {
  readonly ciphertext: string;
  readonly transportId?: string;
  /** CAP-1063: a device-bound key file also names its device; co-decrypt opens it only while that device is not revoked. */
  readonly deviceId?: string;
}

/** What co-decrypt must name to open a Transport-bound or device-bound outer layer. */
export interface CustodyContext {
  readonly transportId: string;
  readonly deviceId?: string;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Recognized Transport metadata must validate; it cannot downgrade to a legacy file. */
export function parseFilesystemCustodyFile(raw: string, orgId: string): FilesystemCustodyFile | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const file = value as Readonly<Record<string, unknown>>;
    if (file.version !== '2.0' || file.org_id !== orgId || file.wrapping_method !== 'local_root'
      || typeof file.encrypted_master_key !== 'string' || !file.encrypted_master_key) return null;
    if (!Object.hasOwn(file, 'transport_id')) return Object.hasOwn(file, 'device_id') ? null : { ciphertext: file.encrypted_master_key };
    if (typeof file.transport_id !== 'string' || !UUID.test(file.transport_id)) return null;
    if (!Object.hasOwn(file, 'device_id')) return { ciphertext: file.encrypted_master_key, transportId: file.transport_id };
    return typeof file.device_id === 'string' && UUID.test(file.device_id)
      ? { ciphertext: file.encrypted_master_key, transportId: file.transport_id, deviceId: file.device_id } : null;
  } catch { return null; }
}

/** Infer row context only for the exact encrypted file being opened, never an unrelated ciphertext. */
export function storedCustodyContext(raw: string | null, orgId: string, ciphertext: string): CustodyContext | undefined {
  if (!raw) return undefined;
  const value: unknown = (() => { try { return JSON.parse(raw); } catch { return null; } })();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Readonly<Record<string, unknown>>;
  if (record.encrypted_master_key !== ciphertext || !Object.hasOwn(record, 'transport_id')) return undefined;
  const parsed = parseFilesystemCustodyFile(raw, orgId);
  if (!parsed?.transportId) throw new FlowRuntimeError('CUSTODY_FILE_INVALID');
  return parsed.deviceId === undefined ? { transportId: parsed.transportId } : { transportId: parsed.transportId, deviceId: parsed.deviceId };
}
