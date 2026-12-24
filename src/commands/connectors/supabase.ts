import type { Source } from '../../portable/configuration';
import { displayName } from '../../portable/sourceIdentity';

// Older project connectors append the ref to the label. Read the original name
// from the unique matching authenticated row, never by parsing an option string.
export function projectDisplay(source: Source, result: unknown): Source {
  if (!source.account_id || !Array.isArray(result)) return source;
  const rows = result.filter(row => row && (row.ref ?? row.id) === source.id && row.organization_id === source.account_id);
  if (rows.length !== 1) return source;
  const ids = [source.id, source.account_id];
  const label = displayName(rows[0].name, ids);
  const account = displayName(rows[0].organization_name, ids);
  return { ...source, ...(label ? {label} : {}), ...(account ? {account_label: account} : {}) };
}

// A planned login uses the existing pairing transport. A plan cannot authorize
// a different executable. Exact binary, version and arguments still need a grant.
export const supabasePairing = {
  service: 'supabase',
  tool: 'supabase',
  legacyPanel: 'access.supabase',
  display: projectDisplay,
} as const;
