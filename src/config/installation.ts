import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { installedData } from './installedData';
import { homedir } from 'node:os';
import selection from './installation.json';
import policy from './originPolicy.json';

// Release data, verified alongside the executable. The install selector
// may name the registered sealed transport, never define one. Keep binds
// its locator to this same origin. Unknown targets fail at startup.
export const standardOrigins = Object.freeze({ ...policy.default, sealedLinks: false } as const);
export const sealedOrigins = Object.freeze({ ...policy.sealed, sealedLinks: true } as const);

const invalid = (): never => { throw new FlowRuntimeError('INVALID_INSTALLATION'); };

export function resolveInstallation(input: unknown, home = homedir()) {
  if (!input || typeof input !== 'object' || !('target' in input) ||
      Object.keys(input).length !== 1) return invalid();
  if (input.target === null) return undefined;
  const target = input.target;
  if (!target || typeof target !== 'object' || !('api' in target) || !('keep' in target) ||
      target.api !== sealedOrigins.api || target.keep !== sealedOrigins.keep ||
      Object.keys(target).length !== 3) return invalid();

  // A dedicated container already isolates its entire home. Bind its
  // installation to that home so a copied selector cannot silently use a
  // different user's default session. Shared hosts use a separate directory.
  if ('isolatedHome' in target && target.isolatedHome === home && home.startsWith('/') && home !== '/')
    return Object.freeze({ ...sealedOrigins, state: '.capy' });
  if ('state' in target && target.state === sealedOrigins.state && /^\.capy-[a-z0-9-]+$/.test(sealedOrigins.state))
    return sealedOrigins;
  return invalid();
}

export const installation = resolveInstallation(installedData('installation.json', selection));
