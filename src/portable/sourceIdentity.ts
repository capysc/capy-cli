import { resemblesToken } from './publicInputs';
import type { Source, sourceRecord } from './configuration';

type Configuration = ReturnType<typeof sourceRecord>;
export type SourceIdentity = Readonly<{
  configuration: Configuration;
  account?: string;
  resource?: string;
  used: boolean;
}>;

// Only send short display names from authenticated discovery. Never forward a provider response.
export function displayName(value: unknown, ids: readonly string[]): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > 0 && text.length <= 160 && /^[\p{L}\p{M}\p{N} .,'’&+_()-]+$/u.test(text) &&
    !/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|[a-z\d_-]{32,}/i.test(text) &&
    !text.split(/\b/).some(resemblesToken) &&
    !ids.some(id => text === id || (id.length >= 12 && text.includes(id))) ? text : undefined;
}

export function sourceIdentity(configuration: Configuration, source: Source, used: boolean, verifiedName?: unknown): SourceIdentity | undefined {
  if (source.account_id !== configuration.account_id || source.id !== configuration.resource_id) return undefined;
  const ids = [source.account_id, source.id];
  const account = displayName(verifiedName, ids) ?? displayName(source.account_label, ids);
  const resource = displayName(source.label, ids);
  return { configuration, used, ...(account ? {account} : {}), ...(resource ? {resource} : {}) };
}
