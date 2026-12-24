import { installation, standardOrigins } from './installation';

export const DEFAULT_KEEP_ORIGIN = standardOrigins.keep;

// The plain command strips shell overrides. Legacy development launchers
// can only override an unconfigured installation.
export function resolveKeepOrigin(): string {
  if (installation) return installation.keep;
  const override = process.env.CAPY_KEEP_ORIGIN;
  return override ? override.replace(/\/+$/, '') : DEFAULT_KEEP_ORIGIN;
}
