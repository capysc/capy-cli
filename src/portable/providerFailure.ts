import { valueAt, type OAuth } from './transportPolicy';
import type { recoveryCopy } from './recoveryCopy';

type Reason = Parameters<typeof recoveryCopy>[1];
export type ProviderStage = Parameters<typeof recoveryCopy>[2];

// Never attach a response, OAuth code, token, URL, or free-form message to this error.
export class ProviderFailure extends Error {
  constructor(readonly reason: Reason, readonly stage: ProviderStage, readonly status?: number) {
    super('PROVIDER_' + reason.toUpperCase());
  }
}

export class UnconfirmedIssue extends Error {
  constructor(readonly saved: () => boolean) {
    super('ISSUANCE_RECONCILIATION_REQUIRED');
  }
}

// Only explicit refusals from the approved POST endpoint can release a create intent.
export const rejectedIssue = (error: unknown) => error instanceof ProviderFailure && error.stage === 'issue' &&
  (error.status === 401 || error.status === 403);

type FailurePolicy = OAuth['cli']['errors'];
async function classifiedFailure(response: Response, policy: FailurePolicy) {
  if (!policy) return;
  // Error payloads are untrusted. Bound even chunked bodies, and ignore prose.
  if (!response.body || !response.headers.get('content-type')?.includes('json')) return;
  const reader = response.body.getReader();
  const consume = async (text: string, bytes: number): Promise<unknown> => {
    const chunk = await reader.read();
    if (chunk.done) return JSON.parse(text);
    if (bytes + chunk.value.byteLength > 8192) return;
    return consume(text + new TextDecoder().decode(chunk.value), bytes + chunk.value.byteLength);
  };
  const body = await consume('', 0).catch(() => undefined);
  await reader.cancel().catch(() => undefined);
  if (!body || typeof body !== 'object') return;
  const code = policy.paths.map(path => valueAt(body, path)).find(v => typeof v === 'string');
  return typeof code === 'string' && Object.hasOwn(policy.codes, code) ? policy.codes[code] : undefined;
}

export async function providerResponse(response: Response, stage: ProviderStage, policy?: FailurePolicy): Promise<Response> {
  if (response.ok) return response;
  const status = response.status;
  const reject = (reason: Reason): never => { throw new ProviderFailure(reason, stage, status); };
  if (status === 429) return reject('limited');
  if (status >= 500 || status === 408) return reject('unavailable');
  const mapped = await classifiedFailure(response, policy);
  // Only safe categories leave this boundary. The response never supplies prompt text.
  if (mapped === 'scope' || /\berror="insufficient_scope"/i.test(response.headers.get('www-authenticate') ?? '')) return reject('scope');
  if (mapped === 'denied' && stage === 'signin') return reject('denied');
  if (status === 403 || mapped === 'permission') return reject('permission');
  if (status === 401 || mapped === 'expired') return reject('expired');
  if (status === 404 && (stage === 'inspect' || stage === 'read')) return reject('source');
  return reject(stage === 'signin' ? 'signin' : 'unavailable');
}
