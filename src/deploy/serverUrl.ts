/** Addresses of servers people host themselves. */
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
