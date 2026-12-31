import type { AdapterCallContext, DeployAdapter, TargetConfig } from '../adapter';
import { publishedOut } from '../findAdapter';
import { connectorAdapter, placeFor, type OutDeps } from '../outAdapter';
import { createDokployAdapter, dokployAdapter } from './dokploy';
import { resolveDokployApiKeyOnce } from '../dokployApiKeyOnce';

/** A target Capy's connector delivers in a batch. Targets with the same `keyGroup` use the same key. */
export type BatchConnector = Readonly<{ adapter: DeployAdapter; keyGroup: string }>;

export type BatchConnectorOf = (target: TargetConfig) => BatchConnector | null;

/** Finds the connectors of these targets, asking Capy once for each kind. Only a place that keeps its variables as one text can take part. */
export async function batchConnectors(targets: readonly TargetConfig[], devMode: boolean, published: typeof publishedOut = publishedOut, deps: OutDeps = {}): Promise<BatchConnectorOf> {
  const kinds = [...new Set(targets.map(({ kind }) => kind))];
  const found = new Map(await Promise.all(kinds.map(async (kind) => [kind, await published(kind, devMode)] as const)));
  return ({ kind, options }) => {
    const connector = found.get(kind);
    if (!connector || !placeFor(connector.out, options)?.text) return null;
    const { address } = connector.out;
    return {
      adapter: connectorAdapter(connector, options, { log: () => undefined, ...deps }),
      keyGroup: JSON.stringify([kind, options.tokenEnv ?? '', typeof address === 'string' ? '' : options[address.option]]),
    };
  };
}

// Without a connector, one trusted provider supports the repo-free CI batch protocol. The ordinary
// deploy registry, mode defaults and discovery hints cannot opt others into it.
export type BatchAccess = AdapterCallContext['resolvedApiKey'];
export const quietDokployAdapter = (): DeployAdapter => createDokployAdapter({ log: () => undefined });
export const batchProvider = {
  id: dokployAdapter.id,
  create: quietDokployAdapter,
  credentialGroup: (target: TargetConfig) => JSON.stringify([target.options.tokenEnv ?? '', target.options.baseUrl]),
  resolve: (adapter: DeployAdapter, target: TargetConfig, orgId: string, devMode: boolean): Promise<BatchAccess> =>
    resolveDokployApiKeyOnce(adapter, target, orgId, devMode, false),
} as const;
