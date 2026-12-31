/** What delivers a saved target: Capy's connector for it when that can do everything the target asks, else the built-in adapter. */
import { selectedDeployment } from '../config/connectorDeployment';
import { resolveActiveUrl } from '../config/profileConfig';
import { Auth, type KeyConnector, type Out } from '../flow/connector';
import type { DeployAdapter, TargetConfig } from './adapter';
import { connectorAdapter, placeFor } from './outAdapter';
import { setUpTarget } from './outSetup';
import { getAdapter } from './registry';

/** The sign-in to read Capy's catalog with. Null when none can be read here. */
async function catalogAuth(devMode: boolean) {
  const deployment = selectedDeployment();
  // Connectors come only from the Capy this command already talks to.
  if (!deployment || deployment.api !== resolveActiveUrl(devMode)) return null;
  const { AuthService } = await import('../auth/authService');
  return new AuthService(deployment.api, devMode);
}

/** The connector Capy publishes for this kind of target, when it can deliver. Null when there is none, or none can be read here. */
export async function publishedOut(kind: string, devMode: boolean): Promise<(KeyConnector & Readonly<{ out: Out }>) | null> {
  const auth = await catalogAuth(devMode);
  if (!auth) return null;
  const { fromCatalog } = await import('../flow/findConnector');
  const connector = (await fromCatalog(auth, kind))?.connector;
  return connector?.auth === Auth.OrgKey && connector.id === kind && connector.out ? { ...connector, out: connector.out } : null;
}

export async function adapterForTarget(
  { kind, options }: Pick<TargetConfig, 'kind' | 'options'>,
  devMode: boolean,
  published: typeof publishedOut = publishedOut,
): Promise<DeployAdapter | null> {
  const connector = await published(kind, devMode);
  if (connector && placeFor(connector.out, options)) return connectorAdapter(connector, options);
  // Without a built-in adapter the connector still answers, because it can say what the target is missing.
  return getAdapter(kind) ?? (connector && connectorAdapter(connector, options));
}

/** What sets up a target: Capy's connector when it can list the places of a new one or hold the saved settings, else the built-in adapter. */
export async function adapterForSetup(
  { kind, options }: Pick<TargetConfig, 'kind' | 'options'>,
  devMode: boolean,
  published: typeof publishedOut = publishedOut,
): Promise<DeployAdapter | null> {
  const builtIn = getAdapter(kind);
  const connector = await published(kind, devMode);
  const covers = connector !== null && (Object.keys(options).length === 0 ? connector.out.places.every(({ find }) => find !== undefined) : placeFor(connector.out, options) !== null);
  if (builtIn && !covers) return builtIn;
  // Every variable starts out picked: only the person knows which ones the provider needs while it builds.
  return connector && { ...connectorAdapter(connector, {}), presumeVars: ({ buildTime, runtime }) => [...buildTime, ...runtime].toSorted(), setup: async input => {
    const target = await setUpTarget(connector, input, devMode);
    return { ...target, adapter: connectorAdapter(connector, target.options) };
  } };
}

/** The providers a target can be set up for that have no built-in adapter. */
export async function publishedTargets(devMode: boolean): Promise<readonly Readonly<{ id: string; label: string }>[]> {
  const auth = await catalogAuth(devMode);
  if (!auth) return [];
  const { targetsInCatalog } = await import('../flow/findConnector');
  return (await targetsInCatalog(auth)).filter(({ id }) => getAdapter(id) === null);
}
