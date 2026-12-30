/** What delivers a saved target: Capy's connector for it when that can do everything the target asks, else the built-in adapter. */
import { selectedDeployment } from '../config/connectorDeployment';
import { resolveActiveUrl } from '../config/profileConfig';
import { Auth, type KeyConnector, type Out } from '../flow/connector';
import type { DeployAdapter, TargetConfig } from './adapter';
import { canDeliver, connectorAdapter } from './outAdapter';
import { getAdapter } from './registry';

/** The connector Capy publishes for this kind of target, when it can deliver. Null when there is none, or none can be read here. */
async function publishedOut(kind: string, devMode: boolean): Promise<(KeyConnector & Readonly<{ out: Out }>) | null> {
  const deployment = selectedDeployment();
  // Connectors come only from the Capy this command already talks to.
  if (!deployment || deployment.api !== resolveActiveUrl(devMode)) return null;
  const { AuthService } = await import('../auth/authService');
  const { fromCatalog } = await import('../flow/findConnector');
  const connector = (await fromCatalog(new AuthService(deployment.api, devMode), kind))?.connector;
  return connector?.auth === Auth.OrgKey && connector.id === kind && connector.out ? { ...connector, out: connector.out } : null;
}

export async function adapterForTarget(
  { kind, options }: Pick<TargetConfig, 'kind' | 'options'>,
  devMode: boolean,
  published: typeof publishedOut = publishedOut,
): Promise<DeployAdapter | null> {
  const connector = await published(kind, devMode);
  return connector && canDeliver(connector.out, options) ? connectorAdapter(connector, options) : getAdapter(kind);
}
