/** What delivers a saved target: Capy's connector for it when that can do everything the target asks, else the built-in adapter. */
import { selectedDeployment } from '../config/connectorDeployment';
import { resolveActiveUrl } from '../config/profileConfig';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { Auth, type KeyConnector, type Out } from '../flow/connector';
import { signInRemedy } from '../auth/signInCopy';
import { CapyError, ERROR_CODES } from '../types/index';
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

/** The catalog refuses with a code alone. Every command that reads it from here shows a person the message too. */
async function readCatalog<T>(devMode: boolean, read: () => Promise<T>): Promise<T> {
  const { ConnectorIssue, ConnectorMissing } = await import('../flow/findConnector');
  return read().catch((error: unknown) => {
    if (error instanceof FlowRuntimeError && error.code === ERROR_CODES.NOT_SIGNED_IN) throw new CapyError(`You are not signed in to Capy. ${signInRemedy(devMode)}`, error.code); // COPY-FLAG
    if (!(error instanceof ConnectorMissing)) throw error;
    const said: Partial<Record<typeof error.code, string>> = {
      [ConnectorIssue.UpdateRequired]: 'This version of Capy is too old for this connector. Update Capy, then try again.',
      [ConnectorIssue.NotFound]: 'Capy has no connector with that name. Connector names are lowercase.',
    };
    throw new CapyError(said[error.code] ?? "Capy's list of connectors can't be read right now. Try again in a moment.", error.code); // COPY-FLAG
  });
}

/** The connector Capy publishes for this kind of target, when it can deliver. Null when there is none, or none can be read here. */
export async function publishedOut(kind: string, devMode: boolean): Promise<(KeyConnector & Readonly<{ out: Out }>) | null> {
  const auth = await catalogAuth(devMode);
  if (!auth) return null;
  const { fromCatalog } = await import('../flow/findConnector');
  const connector = (await readCatalog(devMode, () => fromCatalog(auth, kind)))?.connector;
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
  return connector && { ...connectorAdapter(connector, {}), setup: async input => {
    const target = await setUpTarget(connector, input, devMode);
    return { ...target, adapter: connectorAdapter(connector, target.options) };
  } };
}

/** The providers a target can be set up for that have no built-in adapter. */
export async function publishedTargets(devMode: boolean): Promise<readonly Readonly<{ id: string; label: string }>[]> {
  const auth = await catalogAuth(devMode);
  if (!auth) return [];
  const { targetsInCatalog } = await import('../flow/findConnector');
  return (await readCatalog(devMode, () => targetsInCatalog(auth))).filter(({ id }) => getAdapter(id) === null);
}
