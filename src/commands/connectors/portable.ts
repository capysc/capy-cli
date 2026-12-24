import type { Source } from '../../portable/configuration';
import type { Spec } from '../../portable/definition';
import { supabasePairing } from './supabase';
import { resendOAuth } from './resend';

type Row = Readonly<Record<string, unknown>>;
type PairingPlugin = Readonly<{
  service: string;
  tool: string;
  legacyPanel?: typeof legacyPairingPanel;
  display: (source: Source, response: unknown) => Source;
}>;
type OAuthPlugin = Readonly<{
  service: string;
  issuer: string;
  accountLabel: (claims: Row, account: string) => string | undefined;
  supportsReplacement: (spec: Spec, access: string, fields: readonly string[]) => boolean;
  permitsReplacement: (spec: Spec, access: string, fields: readonly string[], policy: Row) => boolean;
}>;

// Compile trusted hooks into the CLI. Packages can neither install plugins
// nor grant themselves privileges. Do not expose a legacy connect/import verb.
const pairing: readonly PairingPlugin[] = [supabasePairing];
const oauth: readonly OAuthPlugin[] = [resendOAuth];
const unique = <T>(matches: readonly T[]) => matches.length === 1 ? matches[0] : undefined;

export const pairingFor = (service: string, tool: string | undefined) =>
  unique(pairing.filter(plugin => plugin.service === service && plugin.tool === tool));
export const supportsReplacement = (spec: Spec, access: string, fields: readonly string[]) =>
  !!unique(oauth.filter(plugin => plugin.service === spec.service &&
    plugin.supportsReplacement(spec, access, fields)));
export const oauthFor = (service: string, issuer: string) =>
  unique(oauth.filter(plugin => plugin.service === service && plugin.issuer === issuer));

// Existing authenticated plans may reference this one historic panel. A new
// pairing plugin only gets the generic panel and cannot inherit the alias.
export const legacyPairingPanel = supabasePairing.legacyPanel;
