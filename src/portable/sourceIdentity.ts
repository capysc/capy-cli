import type { Source, sourceRecord } from './configuration';

type Configuration = ReturnType<typeof sourceRecord>;
export type SourceIdentity = Readonly<{
  configuration: Configuration;
  account?: string;
  resource?: string;
  used: boolean;
}>;

// Only send short display names from authenticated discovery. Never forward a provider response.
function displayName(value: unknown, ids: readonly string[]): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > 0 && text.length <= 160 && /^[\p{L}\p{M}\p{N} .,'’&+_()-]+$/u.test(text) &&
    !/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|[a-z\d_-]{32,}|\b(?:re_|sk_|sb_secret_|eyJ)/i.test(text) &&
    !ids.some(id => text === id || (id.length >= 12 && text.includes(id))) ? text : undefined;
}

export function sourceIdentity(configuration: Configuration, source: Source, used: boolean, verifiedName?: unknown): SourceIdentity | undefined {
  if (source.account_id !== configuration.account_id || source.id !== configuration.resource_id) return undefined;
  const ids = [source.account_id, source.id];
  const account = displayName(verifiedName, ids) ?? displayName(source.account_label, ids);
  const resource = displayName(source.resource_label ?? source.label, ids);
  return { configuration, used, ...(account ? {account} : {}), ...(resource ? {resource} : {}) };
}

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
