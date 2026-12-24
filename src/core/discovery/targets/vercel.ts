import type { Catalog, DiscoveredTarget, DiscoveryInput } from '../scan';
import { type TargetPlugin, isNamed, token } from './common';
import { DEFAULT_VERCEL_TOKEN_ENV, VERCEL_CONNECTOR_SECRET_NAME } from '../../../deploy/vercelApi';

const VERCEL_NAMES = /^VERCEL_(TOKEN|ORG_ID|PROJECT_ID)$/i;

function vercel(input: DiscoveryInput, catalog: Catalog, readByCode: ReadonlyMap<string, readonly string[]>): DiscoveredTarget[] {
  const rule = catalog.infrastructure.vercel;
  const system = rule.systemNames.map((pattern) => new RegExp(pattern));
  const readsSystem = [...readByCode].filter(([name]) => system.some((pattern) => pattern.test(name))).flatMap(([name, places]) => places.slice(0, 1).map((at) => `${at} (${name})`));
  const found = [
    ...input.files.filter((file) => rule.files.some((name) => isNamed(file.path, name))).map((file) => file.path),
    ...input.envNames.filter((name) => VERCEL_NAMES.test(name)).map((name) => `.env:${name}`),
    ...readsSystem,
    ...(input.envIsSet(DEFAULT_VERCEL_TOKEN_ENV) ? [`env:${DEFAULT_VERCEL_TOKEN_ENV}`] : []),
  ];
  if (found.length === 0) return [];
  return [{
    target: 'vercel',
    label: rule.label,
    found,
    environments: [],
    adapters: vercelTarget.adapters,
    token: vercelTarget.token(input),
    needs: vercelTarget.needs,
    next: `${input.bin} connect vercel --discover --dry-run --json`,
  }];
}

export const vercelTarget = {
  id: 'vercel',
  needs: 'A Vercel access token, saved by an organization owner or admin.', // COPY-FLAG
  adapters: ['vercel'],
  fillCommand: 'capy deploy vercel --discover',
  token: (input) => token(input, VERCEL_CONNECTOR_SECRET_NAME, DEFAULT_VERCEL_TOKEN_ENV),
  detect: vercel,
} as const satisfies TargetPlugin;
