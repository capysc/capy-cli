import type { Catalog, DiscoveredTarget, DiscoveryInput } from '../scan';
import { type TargetPlugin, basename, markerLines, token } from './common';
import { DEFAULT_TOKEN_ENV as DOKPLOY_TOKEN_ENV, DOKPLOY_BASE_URL_VAR_NAME, DOKPLOY_CONNECTOR_SECRET_NAME } from '../../../deploy/dokployApi';

function isCompose(path: string): boolean {
  return /^(docker-)?compose(\.[A-Za-z0-9_-]+)*\.ya?ml$/.test(basename(path));
}

/** Dokploy leaves no file of its own: its signals are variable names and compose files on its network. */
function dokploy(input: DiscoveryInput, catalog: Catalog): DiscoveredTarget[] {
  const rule = catalog.infrastructure.dokploy;
  const found = [
    ...input.files.filter((file) => isCompose(file.path)).flatMap((file) => markerLines(file, [rule.composeMarker], true)),
    ...input.envNames.filter((name) => /DOKPLOY/i.test(name)).map((name) => `.env:${name}`),
    ...(input.envIsSet(DOKPLOY_TOKEN_ENV) ? [`env:${DOKPLOY_TOKEN_ENV}`] : []),
  ];
  if (found.length === 0) return [];
  return [{
    target: 'dokploy',
    label: rule.label,
    found,
    environments: [],
    adapters: dokployTarget.adapters,
    token: dokployTarget.token(input),
    // Discovery also needs the dashboard URL, which is a system store entry of its own (or `--base-url`).
    settings: [{ name: DOKPLOY_BASE_URL_VAR_NAME, set: `${input.bin} system set ${DOKPLOY_BASE_URL_VAR_NAME}` }],
    needs: dokployTarget.needs,
    next: `${input.bin} connect dokploy --discover --dry-run --json`,
  }];
}

export const dokployTarget = {
  id: 'dokploy',
  needs: 'A Dokploy API key and the dashboard URL, saved by an organization owner or admin.', // COPY-FLAG
  adapters: ['dokploy'],
  fillCommand: 'capy deploy dokploy --discover',
  token: (input) => token(input, DOKPLOY_CONNECTOR_SECRET_NAME, DOKPLOY_TOKEN_ENV),
  detect: dokploy,
} as const satisfies TargetPlugin;
