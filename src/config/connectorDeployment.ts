import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { installation, sealedOrigins, standardOrigins } from './installation';
import { resolveActiveUrl } from './profileConfig';

const deployments = [standardOrigins, sealedOrigins] as const;
export type Deployment = typeof sealedOrigins;

export function configuredPair(api: string | undefined, keep: string | undefined) {
  return deployments.find(pair => pair.api === api && pair.keep === keep);
}

export function pairedOrigins(api: string, keep: string, dev: boolean) {
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/;
  const pair = configuredPair(api, keep);
  return pair === standardOrigins || (!!installation && pair === sealedOrigins) || (dev && (!!pair || (loopback.test(api) && loopback.test(keep))));
}

// Connector conversations require support for sealed navigation. Neither
// ambient cloud defaults nor the KB loopback exception authorize a handoff.
export function protectedPair(api: string | undefined, keep: string | undefined) {
  const pair = configuredPair(api, keep);
  return pair?.sealedLinks ? pair : undefined;
}

export function selectedDeployment() {
  // Validate the raw Keep origin before any URL normalization. A profile can
  // supply the API, but cannot opt into a different Keep or a fallback origin.
  return protectedPair(resolveActiveUrl(true), installation?.keep ?? process.env.CAPY_KEEP_ORIGIN);
}

export function activeConnectorDeployment(): Deployment {
  const deployment = selectedDeployment();
  if (!deployment) throw new FlowRuntimeError('DEPLOYMENT_REQUIRED');
  return deployment;
}

// The child reloads the install policy. Legacy callers inherit raw endpoints. Reject noncanonical values.
export function supportsDetachedFlow() {
  return !!protectedPair(installation?.api ?? process.env.CAPY_API_URL, installation?.keep ?? process.env.CAPY_KEEP_ORIGIN);
}

// Protocol identifier for legacy sealed setup and the registered Keep
// capability. Never derive an authorized target from ambient configuration.
export const sealedLinkOrigin = sealedOrigins.keep;
