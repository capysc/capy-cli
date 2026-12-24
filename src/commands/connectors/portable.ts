import type { Spec } from '../../portable/definition';
import { supabasePairing } from './supabase';
import { resendOAuth } from './resend';

// Compatibility for unmarked packages only. New packages use the verified
// transport in their discovery operation, never this service-name fallback.
export const pairingFor = (service: string, tool: string | undefined) =>
  service === supabasePairing.service && tool === supabasePairing.tool ? supabasePairing : undefined;
export const supportsReplacement = (spec: Spec, access: string, fields: readonly string[]) =>
  resendOAuth.supportsReplacement(spec, access, fields);
export const oauthFor = (service: string, issuer: string) =>
  service === resendOAuth.service && issuer === resendOAuth.issuer ? resendOAuth : undefined;
export const legacyPairingPanel = supabasePairing.legacyPanel;
