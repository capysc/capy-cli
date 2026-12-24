import type { DiscoveredTarget } from '../scan';
import type { TargetPlugin } from './common';
import { dokployTarget } from './dokploy';
import { vercelTarget } from './vercel';
import { awsSsmTarget } from './awsSsm';
import { cloudflareTarget } from './cloudflare';

// Fixed order for scan results. No catalog entry can install or call a detector.
export const targetRegistry: Readonly<Record<DiscoveredTarget['target'], TargetPlugin>> = {
  [dokployTarget.id]: dokployTarget,
  [vercelTarget.id]: vercelTarget,
  [awsSsmTarget.id]: awsSsmTarget,
  [cloudflareTarget.id]: cloudflareTarget,
};
// The public launch vocabulary has a separate order from detection priority.
export const launchTargets = [vercelTarget.id, dokployTarget.id, cloudflareTarget.id, awsSsmTarget.id] as const;
export const targetPlugins = Object.values(targetRegistry);
export const TARGET_NEEDS = Object.fromEntries(targetPlugins.map(({ id, needs }) => [id, needs])) as
  Readonly<Record<DiscoveredTarget['target'], string>>;
