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

async function reasonCode(response: Response) {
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
  const fields = body as Readonly<Record<string, unknown>>;
  return [fields.error, fields.name, fields.code].find(v => typeof v === 'string');
}

export async function providerResponse(response: Response, stage: ProviderStage): Promise<Response> {
  if (response.ok) return response;
  const status = response.status;
  const reject = (reason: Reason): never => { throw new ProviderFailure(reason, stage, status); };
  if (status === 429) return reject('limited');
  if (status >= 500 || status === 408) return reject('unavailable');
  const code = await reasonCode(response);
  if (code === 'invalid_scope' || code === 'insufficient_scope' || code === 'restricted_api_key' ||
      /\berror="insufficient_scope"/i.test(response.headers.get('www-authenticate') ?? '')) return reject('scope');
  if (code === 'access_denied' && stage === 'signin') return reject('denied');
  if (status === 403 || code === 'insufficient_permissions' || code === 'permission_denied') return reject('permission');
  if (status === 401 || code === 'invalid_token' || code === 'invalid_grant') return reject('expired');
  if (status === 404 && (stage === 'inspect' || stage === 'read')) return reject('source');
  return reject(stage === 'signin' ? 'signin' : 'unavailable');
}
