import type { AdapterCallContext, DeployAdapter, TargetConfig } from '../adapter';
import { createDokployAdapter, dokployAdapter } from './dokploy';
import { resolveDokployApiKeyOnce } from '../dokployApiKeyOnce';

// One trusted provider supports the repo-free CI batch protocol. The ordinary
// deploy registry, mode defaults and discovery hints cannot opt others into it.
export type BatchAccess = AdapterCallContext['resolvedApiKey'];
export const quietDokployAdapter = (): DeployAdapter => createDokployAdapter({ log: () => undefined });
export const batchProvider = {
  id: dokployAdapter.id,
  create: quietDokployAdapter,
  credentialGroup: (target: TargetConfig) => String(target.options.tokenEnv ?? ''),
  resolve: (adapter: DeployAdapter, target: TargetConfig, orgId: string, devMode: boolean): Promise<BatchAccess> =>
    resolveDokployApiKeyOnce(adapter, target, orgId, devMode, false),
} as const;
