/**
 * The service's Keep conversation routes (capy `service/src/routes/conversations.ts`, mounted at `/flows`), as the CLI
 * calls them. Flow listing fields are visible to the service. Conversation records remain sealed.
 */
export interface StoredRecord {
  readonly direction: 'c2p' | 'p2c';
  readonly n: number;
  readonly ack: number;
  readonly kind: string;
  readonly name: string;
  readonly record: string;
}

export interface Lease {
  readonly leaseId: string;
  readonly pagePub: string | null;
  readonly last: { readonly c2p: number; readonly p2c: number };
  readonly openBy: string;
  readonly endsAt: string;
}

export interface ReadResult {
  readonly state: string;
  readonly pagePub: string | null;
  readonly records: readonly StoredRecord[];
}

export interface ConversationInfo {
  readonly state: string;
  readonly transportId: string | null;
  readonly pagePub: string | null;
  readonly last: { readonly c2p: number; readonly p2c: number };
}

/** CAP-1126. Only display data explicitly intended for the organization's Flows list. */
export interface FlowListing {
  readonly title: string;
  readonly description: string;
  readonly branch?: string;
  readonly names?: readonly string[];
}

export interface ConversationApi {
  readonly writeCheck?: (id: string, input: Readonly<{ write_digest: string; branch: string; project_id: string }>) => Promise<void>;
  readonly reportIdentity?: (id: string, identity: import('../portable/sourceIdentity').SourceIdentity) => Promise<void>;
  readonly create: (input: { readonly cliPub: string; readonly transportId: string; readonly purpose: string; readonly projectId: string | null; readonly listing?: FlowListing; readonly writeDigest?: string }) => Promise<{ readonly id: string; readonly openBy: string; readonly endsAt: string }>;
  readonly info: (id: string) => Promise<ConversationInfo>;
  readonly lease: (id: string, waitSeconds: number) => Promise<Lease>;
  readonly release: (id: string, leaseId: string) => Promise<void>;
  readonly cancel: (id: string) => Promise<void>;
  /** Registers the hash of the page's write proof (from K_local) before the link is shown. */
  readonly pageAuth: (id: string, pageAuth: string, opening?: Readonly<{ sealedLink: string; openBy: string }>) => Promise<void>;
  /** CAP-983: registers the pairing tab's handoff tag; answers whether that tab is waiting to open the conversation. */
  readonly handoff: (id: string, tag: string) => Promise<{ readonly opensInKeep: boolean }>;
  /** `stored` covers a resend of a record the service already has. */
  readonly post: (id: string, record: Omit<StoredRecord, 'direction' | 'name'>, leaseId: string) => Promise<'stored' | 'ended'>;
  readonly read: (id: string, after: number, waitMs: number) => Promise<ReadResult>;
}

/** A refusal from the service, by its code. */
export class ConversationApiError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = 'ConversationApiError';
  }
}

export type Call = (method: string, path: string, body?: unknown, headers?: Record<string, string>, timeoutMs?: number) =>
  Promise<{ readonly status: number; readonly data: Readonly<Record<string, unknown>> }>;

const string = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const last = (value: unknown): { c2p: number; p2c: number } => {
  const v = (value ?? {}) as Record<string, unknown>;
  return { c2p: Number(v.c2p ?? 0), p2c: Number(v.p2c ?? 0) };
};

const MAX_RECORDS_PER_READ = 32;
const MAX_RECORD_CHARS = 64 * 1024;
const isStoredRecord = (value: unknown): value is StoredRecord => {
  const r = value as Record<string, unknown> | null;
  return r !== null && typeof r === 'object' && (r.direction === 'c2p' || r.direction === 'p2c')
    && Number.isSafeInteger(r.n) && Number.isSafeInteger(r.ack) && typeof r.kind === 'string' && r.kind.length <= 64
    && typeof r.name === 'string' && typeof r.record === 'string' && r.record.length <= MAX_RECORD_CHARS;
};

/** The routes over a call that carries the session (ServiceClient.conversationRequest). */
export function conversationApi(call: Call): ConversationApi {
  const ok = async (method: string, path: string, body?: unknown, headers?: Record<string, string>, timeoutMs?: number) => {
    const res = await call(method, `/flows${path}`, body, headers, timeoutMs);
    if (res.status >= 400) throw new ConversationApiError(string(res.data.code) ?? `HTTP_${res.status}`, res.status);
    return res.data;
  };
  return {
    create: async ({ cliPub, purpose, projectId, transportId, listing, writeDigest }) => {
      const data = await ok('POST', '/conversation', {
        cli_pub: cliPub, purpose, project_id: projectId, transport_id: transportId,
        ...(writeDigest ? { write_digest: writeDigest } : {}),
        ...(listing ? { title: listing.title, description: listing.description } : {}),
        ...(projectId && listing?.branch ? { branch: listing.branch } : {}),
        ...(listing?.names?.length ? { names: listing.names } : {}),
      });
      return { id: String(data.id), openBy: String(data.open_by), endsAt: String(data.ends_at) };
    },
    info: async (id) => {
      const data = await ok('GET', `/${id}/conversation`);
      return { state: String(data.state), transportId: string(data.transport_id), pagePub: string(data.page_pub), last: last(data.last) };
    },
    lease: async (id, waitSeconds) => {
      const data = await ok('POST', `/${id}/lease`, { wait_seconds: waitSeconds });
      return { leaseId: String(data.lease_id), pagePub: string(data.page_pub), last: last(data.last), openBy: String(data.open_by), endsAt: String(data.ends_at) };
    },
    release: async (id, leaseId) => { await ok('DELETE', `/${id}/lease`, undefined, { 'x-capy-lease-id': leaseId }); },
    cancel: async (id) => { await ok('POST', `/${id}/conversation/cancel`); },
    writeCheck: async (id, input) => {
      const response = await call('POST', '/flows/' + encodeURIComponent(id) + '/conversation/write-check', input);
      if (response.status !== 204) throw new ConversationApiError('CONVERSATION_REFUSED', response.status);
    },
    reportIdentity: async (id, identity) => { await ok('POST', `/${id}/conversation/identity`, identity, undefined, 5000); },
    pageAuth: async (id, pageAuth, opening) => {
      await ok('POST', `/${id}/page-auth`, {
        page_auth: pageAuth,
        ...(opening ? { sealed_link: opening.sealedLink, open_by: opening.openBy } : {}),
      });
    },
    handoff: async (id, tag) => {
      const data = await ok('POST', `/${id}/handoff`, { handoff_tag: tag });
      return { opensInKeep: data.opens_in_keep === true };
    },
    post: async (id, record, leaseId) => {
      const data = await ok('POST', `/${id}/records`, { direction: 'c2p', n: record.n, ack: record.ack, kind: record.kind, name: '', record: record.record, lease_id: leaseId });
      return data.ended === true ? 'ended' : 'stored';
    },
    read: async (id, after, waitMs) => {
      const data = await ok('GET', `/${id}/records?after=${after}&wait_ms=${Math.max(0, Math.min(25_000, Math.floor(waitMs)))}`, undefined, undefined, waitMs + 15_000);
      // A body that is cut off, too large or not the read's shape is a failed read, never an ended conversation.
      if (typeof data.state !== 'string' || !['active', 'done', 'cancelled', 'expired'].includes(data.state)) throw new ConversationApiError('CONVERSATION_READ_FAILED', 502);
      // Each record is checked before use; these only bound what the CLI holds (a few records, each one padded body).
      const records = (Array.isArray(data.records) ? data.records : []).slice(0, MAX_RECORDS_PER_READ).filter(isStoredRecord);
      return { state: String(data.state), pagePub: string(data.page_pub), records };
    },
  };
}
