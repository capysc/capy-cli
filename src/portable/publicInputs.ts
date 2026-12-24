import { installed, type Profiles } from './transportPolicy';

// A package cannot turn an arbitrary resource ID into a public value. This is
// the existing set of public reference classes shared by planning and execution.
export const publicResources = Object.freeze([...(installed[0]?.publicResources ?? [])]);
export const isPublicResource = (id: string, profiles: Profiles = installed) =>
  profiles.some(profile => profile.publicResources.includes(id));

export type PublicRequest =
  | Readonly<{ inputKind: 'reference'; count: number }>
  | Readonly<{ inputKind: 'email'; parent: string }>;
export type PublicInputKind = PublicRequest['inputKind'];
// Treat short namespace prefixes and encoded token headers conservatively.
// A new issuer need not be registered to keep these off the public channel.
export const resemblesToken = (value: string) => /^(?:[a-z]{2}_|eyJ)/i.test(value);
// Protected review accepts declared inputs. Public suggestions also exclude even short token prefixes.
export const validReviewAddress = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 254 && /^[a-zA-Z0-9_+.%-]+@[a-zA-Z0-9.-]+$/.test(value) &&
  !/\b(?:[a-z]{2,3}_[a-z0-9_-]{16,}|eyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,})/i.test(value);

export function validPublicInput(kind: PublicInputKind | undefined, value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254 || resemblesToken(value))
    return false;
  return kind === 'email'
    ? validReviewAddress(value)
    : kind === 'reference' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);
}
