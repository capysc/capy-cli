/** Reads a value the person picked in Keep. */
import type { SavedPick } from '../conversation/protocol';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import type { SecretIndexLocation, SecretIndexRow } from '../service/serviceClient';
import { resolveSecretValue, type LocationDecryptor } from '../ui/secretsScreen';
import { PickRefusal } from './question';

/**
 * Keep sends one place the value lives. The same value can live in others, and this person may be able to read only one
 * of those, so every place the index lists for it is tried before the pick is refused. A place that can be read but holds
 * something newer is different: a copy elsewhere is the old value, so the person is asked again.
 */
export async function readPick(pick: SavedPick, decryptAt: LocationDecryptor, index: () => Promise<readonly SecretIndexRow[]>): Promise<string> {
  const { project_id, branch, name, value_hash } = pick;
  const from = (locations: readonly SecretIndexLocation[]) => resolveSecretValue({ name, value_hash, users: [], locations: [...locations] }, decryptAt);
  const first = await from([{ project_id, project_name: '', branch, protected: false, service: null }]);
  if (first.status === 'ok' && first.value) return first.value;
  if (first.status === 'unavailable' && first.code === 'HASH_MISMATCH') throw new FlowRuntimeError(PickRefusal.Moved);
  const rows = await index().catch((): readonly SecretIndexRow[] => []);
  const others = rows.filter(row => row.name === name && row.value_hash === value_hash).flatMap(row => row.locations)
    .filter(at => at.project_id !== project_id || at.branch !== branch);
  const other = await from(others);
  if (other.status === 'ok' && other.value) return other.value;
  throw new FlowRuntimeError(PickRefusal.Unavailable);
}
