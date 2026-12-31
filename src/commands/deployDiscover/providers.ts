/** Explicitly trusted deploy discovery operations. A local detection rule or
 * an installed deployment adapter alone never authorizes remote discovery. */
import type { publishedOut } from '../../deploy/findAdapter';

type Plan = Readonly<{ dryRun: boolean; plan?: string; confirm?: string; baseUrl?: string; key?: string }>;
type Provider = Readonly<{
  id: string;
  acceptsBaseUrl: boolean;
  takesSavedKey?: true;
  run: (input: Plan, devMode: boolean) => Promise<number>;
}>;

/** Capy's connector for this provider when it can list places, else the built-in operation. */
export async function discoveryProvider(id: string, devMode: boolean, published?: typeof publishedOut): Promise<Provider | undefined> {
  const { publishedOut: fromCapy } = await import('../../deploy/findAdapter');
  const connector = await (published ?? fromCapy)(id, devMode);
  const { canDiscover } = await import('./connector');
  if (!connector || !canDiscover(connector)) return discoveryProviders.find(provider => provider.id === id);
  return {
    id,
    acceptsBaseUrl: typeof connector.out.address !== 'string',
    takesSavedKey: true,
    run: async (input, dev) => (await import('./index')).deployConnectorDiscoverCommand(connector, input, dev),
  };
}

export const discoveryProviders: readonly Provider[] = [
  {
    id: 'dokploy',
    acceptsBaseUrl: true,
    run: async (input, devMode) => (await import('./index')).deployDokployDiscoverCommand(input, devMode),
  },
  {
    id: 'vercel',
    acceptsBaseUrl: false,
    run: async ({ dryRun, plan, confirm }, devMode) =>
      (await import('./index')).deployVercelDiscoverCommand({ dryRun, plan, confirm }, devMode),
  },
];
