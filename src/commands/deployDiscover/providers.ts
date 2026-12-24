/** Explicitly trusted deploy discovery operations. A local detection rule or
 * an installed deployment adapter alone never authorizes remote discovery. */
type Plan = Readonly<{ dryRun: boolean; plan?: string; confirm?: string; baseUrl?: string }>;
type Provider = Readonly<{
  id: string;
  acceptsBaseUrl: boolean;
  run: (input: Plan, devMode: boolean) => Promise<number>;
}>;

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
