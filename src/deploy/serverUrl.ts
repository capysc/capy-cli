/** Addresses of servers people host themselves. */
import { ERROR_CODES } from '../types/index';

/** The organization's key may not go to this address. No other key may either, so nothing falls back after it. */
export const isAddressRefusal = (code: string): boolean =>
  code === ERROR_CODES.SYSTEM_STORE_ADDRESS_DIFFERS || code === ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING;

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** Why a self-hosted server's address is unusable, or null. Shared with the setup prompts. */
export function baseUrlProblem(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) return 'required';
  const url = parseUrl(raw.trim());
  if (!url) return 'not a URL';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    return 'must start with https://';
  }
  return null;
}
