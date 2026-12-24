import allowed from '../config/publicResources.json';

// A package cannot turn an arbitrary resource ID into a public value. This is
// the existing set of public reference classes shared by planning and execution.
export const publicResources = Object.freeze([...allowed]);
export const isPublicResource = (id: string) => publicResources.some(resource => resource === id);

export type PublicRequest =
  | Readonly<{ inputKind: 'reference'; count: number }>
  | Readonly<{ inputKind: 'email'; parent: string }>;
export type PublicInputKind = PublicRequest['inputKind'];
export function validPublicInput(kind: PublicInputKind | undefined, value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254 || /^(?:sk_|rk_|re_|eyJ|sb_secret_)/i.test(value))
    return false;
  return kind === 'email'
    ? /^[a-zA-Z0-9_+.%-]+@[a-zA-Z0-9.-]+$/.test(value)
    : kind === 'reference' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);
}
