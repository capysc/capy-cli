/**
 * The CLI end of a Keep conversation (capy.conv.c.v1, CAP-921, spec 3m; Security doc "capy.conv.c.v1 as built").
 *
 * The service is assumed to lie. Everything the CLI uses is checked here:
 *   - MUST 1, 2: the page's hello is opened and its helloTag checked before any field is used. A hello that fails
 *     ends the conversation with one generic failure, and p2c 1 is never counted as accepted.
 *   - MUST 3: the context (user, org, project, purpose, Transport) comes from the CLI's own state, never the service.
 *   - MUST 6: an answer must name the open question and acknowledge the record that asked it.
 *   - MUST 7: one key pair per conversation, one hello, and counters persisted before each record leaves.
 *   - MUST 8: the end is an authenticated record, sent by either side.
 *   - MUST 9: the deadlines (15 minutes to the hello, 1 hour in all, 15 minutes after a secret turn) are enforced here.
 *   - MUST 10: the recovery file, which holds the private key, is erased at the end.
 */
import {
  acceptAck, acceptNumber, authKey, b64u, cliTag, helloKey, helloTag, newKeyPair, openRecord, pinFor, sealRecord,
  sessionKeys, tagsEqual, unb64u, type ConversationContext, type ConversationKeyPair, type SessionKeys,
} from '../crypto/conversationWire';
import { ConversationApiError, type ConversationApi, type Lease, type StoredRecord } from './api';
import { decodeAnswer, decodeEnd, decodeHello, encodeBody, type AnswerBody, type EndBody, type Outcome } from './protocol';
import type { ConversationState, PendingQuestion, RecoveryStore } from './recovery';

export const SECRET_TURN_SECONDS = 15 * 60;

/** Every way a conversation can stop a run. `code` is the CLI's refusal code. */
export class ConversationStop extends Error {
  constructor(readonly code: string, readonly erased: boolean) {
    super(code);
    this.name = 'ConversationStop';
  }
}

export interface EngineDeps {
  readonly api: ConversationApi;
  readonly store: RecoveryStore;
  /** This machine's K_local for the org and user. */
  readonly localRoot: (orgId: string, userId: string) => Buffer | null;
  readonly now?: () => number;
  /** Waits between reads when the service answers at once with nothing (it long-polls, so this is a guard). */
  readonly sleep?: (ms: number) => Promise<void>;
}

const IDLE_MS = 1_000;

export interface OpenInput {
  readonly userId: string;
  readonly orgId: string;
  readonly projectId: string | null;
  readonly purpose: 'setup' | 'add' | 'edit' | 'rotate';
  readonly transportId: string;
  readonly folder: string;
  readonly answers?: Readonly<Record<string, string>>;
}

/** The link the person opens: the pin rides in the fragment, which the service never sees. */
export function conversationUrl(keepOrigin: string, state: Pick<ConversationState, 'id' | 'k'>): string {
  return `${keepOrigin}/flow/conversation?f=${encodeURIComponent(state.id)}#k=${state.k}`;
}

/** A short fingerprint of the pin, which the page shows too, so the person can match the two. */
export function conversationFingerprint(k: string): string {
  const hex = unb64u(k).subarray(0, 6).toString('hex').toUpperCase();
  return hex.match(/.{4}/g)!.join('-');
}

/** Creates the conversation at the service and saves its recovery file before anything else can use it. */
export async function openConversation(deps: EngineDeps, input: OpenInput): Promise<ConversationState> {
  if (!deps.localRoot(input.orgId, input.userId)) throw new ConversationStop('CONVERSATION_LOCAL_KEY_MISSING', false);
  const pair = newKeyPair();
  const created = await deps.api.create({ cliPub: b64u(pair.publicKey), purpose: input.purpose, projectId: input.projectId });
  const state: ConversationState = {
    v: 1, id: created.id, userId: input.userId, orgId: input.orgId, projectId: input.projectId ?? '', purpose: input.purpose,
    transportId: input.transportId, k: b64u(pinFor(created.id, pair.publicKey)), cliPrivate: b64u(pair.privateKey),
    cliPub: b64u(pair.publicKey), pagePub: null, unlock: null, protection: null, openBy: created.openBy, endsAt: created.endsAt,
    folder: input.folder, sent: 0, received: 0, peerAck: 0, outbox: [], goals: [], pending: null, answers: input.answers ?? {},
    secretSince: null,
  };
  try {
    deps.store.save(state);
  } catch (error) {
    await deps.api.cancel(created.id).catch(() => undefined);
    throw error;
  }
  return state;
}

export type Event =
  | { readonly kind: 'hello' }
  | { readonly kind: 'answer'; readonly question: PendingQuestion; readonly answer: AnswerBody }
  | { readonly kind: 'ended'; readonly outcome: Outcome | 'expired'; readonly code?: string }
  | { readonly kind: 'timeout' };

/** One rerun's hold on a conversation: it has the lease until `release`. */
export class ConversationRun {
  private keys: SessionKeys | null = null;

  private constructor(private readonly deps: EngineDeps, private current: ConversationState, private readonly lease: Lease) {}

  get state(): ConversationState { return this.current; }
  get helloDone(): boolean { return this.current.pagePub !== null; }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private ctx(): ConversationContext {
    const s = this.current;
    return { id: s.id, k: unb64u(s.k), userId: s.userId, orgId: s.orgId, projectId: s.projectId, purpose: s.purpose, transportId: s.transportId };
  }
  private pair(): ConversationKeyPair { return newKeyPair(unb64u(this.current.cliPrivate)); }
  private kAuth(): Buffer {
    const kLocal = this.deps.localRoot(this.current.orgId, this.current.userId);
    if (!kLocal) throw new ConversationStop('CONVERSATION_LOCAL_KEY_MISSING', false);
    return authKey(kLocal, this.current.id, unb64u(this.current.k));
  }
  private sessionKeys(): SessionKeys {
    if (!this.keys) this.keys = sessionKeys(this.pair(), 'cli', this.kAuth(), this.ctx(), unb64u(this.current.cliPub), unb64u(this.current.pagePub!));
    return this.keys;
  }
  private save(next: ConversationState): void {
    this.deps.store.save(next);
    this.current = next;
  }

  /** The deadline that has passed, if any (MUST 9). */
  static expiredCode(state: ConversationState, now: number): string | null {
    if (now >= Date.parse(state.endsAt)) return 'CONVERSATION_EXPIRED';
    if (state.pagePub === null && now >= Date.parse(state.openBy)) return 'CONVERSATION_NOT_OPENED';
    if (state.secretSince !== null && now >= Date.parse(state.secretSince) + SECRET_TURN_SECONDS * 1000) return 'CONVERSATION_EXPIRED';
    return null;
  }

  /** Takes the lease for one rerun. A second rerun gets CONVERSATION_LEASE_INVALID until this one releases it or it lapses. */
  static async start(deps: EngineDeps, state: ConversationState, waitSeconds: number): Promise<ConversationRun> {
    const now = (deps.now ?? Date.now)();
    const late = ConversationRun.expiredCode(state, now);
    if (late !== null) {
      await deps.api.cancel(state.id).catch(() => undefined);
      deps.store.erase(state.userId, state.id);
      throw new ConversationStop(late, true);
    }
    const lease = await deps.api.lease(state.id, waitSeconds).catch((error: unknown) => {
      if (error instanceof ConversationApiError) throw ConversationRun.fromApi(deps, state, error);
      throw error;
    });
    return new ConversationRun(deps, state, lease);
  }

  /** A service refusal as a stop. An ended or expired conversation's recovery file goes. */
  private static fromApi(deps: EngineDeps, state: ConversationState, error: ConversationApiError): ConversationStop {
    const final = ['CONVERSATION_ENDED', 'CONVERSATION_EXPIRED', 'CONVERSATION_NOT_FOUND', 'CONVERSATION_PAGE_KEY_PINNED'].includes(error.code);
    if (final) deps.store.erase(state.userId, state.id);
    return new ConversationStop(error.code, final);
  }

  async release(): Promise<void> {
    await this.deps.api.release(this.current.id, this.lease.leaseId).catch(() => undefined);
  }

  /** Seals one c2p record, persists it as unsent, then posts it. A resend after a lost reply is harmless. */
  async send(kind: 'cli-hello' | 'turn' | 'end', body: unknown, ackOverride?: number): Promise<number> {
    const key = this.sessionKeys().c2p;
    const n = this.current.sent + 1;
    const ack = ackOverride ?? this.current.received;
    const record = sealRecord(key, { id: this.current.id, direction: 'c2p', n, ack, kind, name: '' }, encodeBody(body));
    this.save({ ...this.current, sent: n, outbox: [...this.current.outbox, { n, ack, kind, record }] });
    await this.flush();
    return n;
  }

  /** Posts every record not yet confirmed, in order. */
  async flush(): Promise<void> {
    for (const outgoing of this.current.outbox) {
      try {
        await this.deps.api.post(this.current.id, outgoing, this.lease.leaseId);
      } catch (error) {
        if (error instanceof ConversationApiError) throw ConversationRun.fromApi(this.deps, this.current, error);
        throw error;
      }
      this.save({ ...this.current, outbox: this.current.outbox.filter((o) => o.n !== outgoing.n) });
    }
  }

  /** Records a change to the conversation's own state (goals, the open question, answers) in the recovery file. */
  update(change: (state: ConversationState) => ConversationState): void {
    this.save(change(this.current));
  }

  /** Waits until `deadline` for the page, and returns the first thing that needs the caller. */
  async next(deadline: number): Promise<Event> {
    await this.flush();
    for (;;) {
      const late = ConversationRun.expiredCode(this.current, this.now());
      if (late !== null) return this.finish({ kind: 'ended', outcome: 'expired', code: late }, true);
      const remaining = Math.min(deadline, Date.parse(this.current.endsAt)) - this.now();
      if (remaining <= 0) return { kind: 'timeout' };
      const read = await this.deps.api.read(this.current.id, this.current.received, Math.min(remaining, 25_000)).catch((error: unknown) => {
        if (error instanceof ConversationApiError) throw ConversationRun.fromApi(this.deps, this.current, error);
        throw error;
      });
      for (const record of read.records) {
        const event = await this.accept(record, read.pagePub);
        if (event !== null) return event;
      }
      if (read.records.length === 0 && read.state !== 'active') {
        return this.finish({ kind: 'ended', outcome: read.state === 'done' ? 'succeeded' : read.state === 'expired' ? 'expired' : 'cancelled' }, true);
      }
      if (read.records.length === 0) {
        await (this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(Math.min(IDLE_MS, Math.max(0, deadline - this.now())));
      }
    }
  }

  /** Ends the conversation with an authenticated end record, then erases the recovery file. */
  async end(outcome: Outcome, summary?: Readonly<Record<string, unknown>>, code?: string): Promise<void> {
    const body: EndBody = { v: 1, outcome, ...(code ? { code } : {}), ...(summary ? { summary } : {}) };
    if (this.helloDone) await this.send('end', body);
    else await this.deps.api.cancel(this.current.id).catch(() => undefined);
    this.deps.store.erase(this.current.userId, this.current.id);
  }

  private async finish(event: Event, erase: boolean): Promise<Event> {
    if (erase) {
      await this.deps.api.cancel(this.current.id).catch(() => undefined);
      this.deps.store.erase(this.current.userId, this.current.id);
    }
    return event;
  }

  /** A record the service handed over. Anything that fails a check is a lying service: one generic failure. */
  private async accept(record: StoredRecord, pagePub: string | null): Promise<Event | null> {
    const s = this.current;
    if (record.direction !== 'p2c' || record.name !== '' || !acceptNumber(s.received, record.n)) return this.refuse();
    if (record.n === 1) return this.hello(record, pagePub);
    if (!acceptAck(s.peerAck, record.ack, s.sent)) return this.refuse();
    let plaintext: Buffer;
    try {
      plaintext = openRecord(this.sessionKeys().p2c, { id: s.id, direction: 'p2c', n: record.n, ack: record.ack, kind: record.kind, name: '' }, record.record);
    } catch {
      return this.refuse();
    }
    const accepted = { ...s, received: record.n, peerAck: record.ack };
    if (record.kind === 'end') {
      let end: EndBody;
      try { end = decodeEnd(plaintext); } catch { return this.refuse(); }
      this.save(accepted);
      this.deps.store.erase(s.userId, s.id);
      return { kind: 'ended', outcome: end.outcome, ...(end.code ? { code: end.code } : {}) };
    }
    if (record.kind !== 'answer') { this.save(accepted); return null; }
    let answer: AnswerBody;
    try { answer = decodeAnswer(plaintext); } catch { return this.refuse(); }
    this.save(accepted);
    const question = s.pending;
    // An answer to a question that is no longer open, or one sent before the page saw that question, is stale: counted, not used.
    if (question === null || answer.turn !== question.id || record.ack < question.n) return null;
    return { kind: 'answer', question, answer };
  }

  private async hello(record: StoredRecord, pagePub: string | null): Promise<Event | null> {
    const s = this.current;
    if (record.kind !== 'hello' || record.ack !== 0 || pagePub === null) return this.refuse();
    const ctx = this.ctx();
    const cliPub = unb64u(s.cliPub);
    const kAuth = this.kAuth();
    let page: Buffer;
    let hello: ReturnType<typeof decodeHello>;
    try {
      page = unb64u(pagePub);
      const key = helloKey(this.pair(), 'cli', ctx, cliPub, page);
      hello = decodeHello(openRecord(key, { id: s.id, direction: 'p2c', n: 1, ack: 0, kind: 'hello', name: '' }, record.record));
      if (!tagsEqual(helloTag(kAuth, ctx, page, hello.unlock, hello.protection), unb64u(hello.tag))) return this.refuse();
    } catch {
      return this.refuse();
    }
    this.save({ ...s, pagePub, unlock: hello.unlock, protection: hello.protection, received: 1, peerAck: 0 });
    this.keys = null;
    await this.send('cli-hello', { v: 1, tag: b64u(cliTag(kAuth, ctx, cliPub, page)) }, 1);
    return { kind: 'hello' };
  }

  /** One generic failure for anything a lying service could cause. The conversation is cancelled and its key erased. */
  private async refuse(): Promise<never> {
    await this.deps.api.cancel(this.current.id).catch(() => undefined);
    this.deps.store.erase(this.current.userId, this.current.id);
    throw new ConversationStop('CONVERSATION_REFUSED', true);
  }
}
