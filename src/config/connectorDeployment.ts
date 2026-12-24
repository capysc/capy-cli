import { DEFAULT_KEEP_ORIGIN } from './keepOrigin';
import { DEFAULT_CLOUD_URL, resolveActiveUrl } from './profileConfig';

// Existing endpoint pairs from the authenticated knowledge reader. A profile
// supplies the API only. Never infer a Keep host or trust unrelated overrides.
const cloud = Object.freeze({ api: DEFAULT_CLOUD_URL, keep: DEFAULT_KEEP_ORIGIN, sealedLinks: false } as const);
const preview = Object.freeze({
  api: 'https://staging-api.capy.sc',
  keep: 'https://staging-keep.capy.sc',
  sealedLinks: true,
} as const);
const deployments = [cloud, preview] as const;
export type Deployment = Extract<typeof deployments[number], { readonly sealedLinks: true }>;

export function configuredPair(api: string | undefined, keep: string | undefined) {
  return deployments.find(pair => pair.api === api && pair.keep === keep);
}

export function pairedOrigins(api: string, keep: string, dev: boolean) {
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/;
  const pair = configuredPair(api, keep);
  return pair === cloud || (dev && (!!pair || (loopback.test(api) && loopback.test(keep))));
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
  return protectedPair(resolveActiveUrl(true), process.env.CAPY_KEEP_ORIGIN);
}

export function activeConnectorDeployment(): Deployment {
  const deployment = selectedDeployment();
  if (!deployment) throw Error('DEPLOYMENT_REQUIRED');
  return deployment;
}

// The detached process inherits raw endpoints. Reject noncanonical values.
export function supportsDetachedFlow() {
  return !!protectedPair(process.env.CAPY_API_URL, process.env.CAPY_KEEP_ORIGIN);
}

// Protocol identifier for legacy sealed setup and the registered Keep
// capability. Never derive an authorized target from ambient configuration.
export const sealedLinkOrigin = preview.keep;
