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
 *   - MUST 9: the deadlines (1 hour to open within the 1-hour lifetime, 15 minutes after a secret turn) are enforced here.
 *   - MUST 10: the recovery file, which holds the private key, is erased at the end.
 */
import { createHash } from 'node:crypto';
import { clean } from '@noble/hashes/utils.js';
import { scrub } from '../utils/scrub';
import {
  acceptAck, acceptNumber, ackedHash, authKey, b64u, handoffTag, pageWriteHash, cliTag, helloKey, helloTag, newKeyPair, openRecord, pinFor, sealRecord,
  sessionKeys, tagsEqual, unb64u, type ConversationContext, type ConversationKeyPair, type SessionKeys,
} from '../crypto/conversationWire';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { sealOpeningPin, sealedLinkOrigin, sealedLocator, type LinkState } from './sealedLink';
import { takeHandoff } from './handoff';
import { ConversationApiError, type ConversationApi, type FlowListing, type Lease, type StoredRecord } from './api';
import { type DashboardValidator, decodeSavedPick, decodeDashboardAnswer, decodeAnswer, decodeEnd, decodeHello, encodeBody, type AnswerBody, type EndBody, type Outcome } from './protocol';
import {
  capPending, CONVERSATION_CUT, MAX_CONVERSATION_OUTPUT_CHARS, MAX_CONVERSATION_OUTPUT_RECORDS, MAX_PIECE_CHARS, pieces, scrubbedOutput,
  type OutputChunk, type PendingOutput,
} from './outputStream';
import { stateExpired, type ConversationAbout, type ConversationState, type Outgoing, type PendingQuestion, type RecoveryStore } from './recovery';

export const SECRET_TURN_SECONDS = 15 * 60;
/** The person has this long to open the link, and the conversation lasts this long in all (MUST 9). */
export const LIFETIME_SECONDS = 60 * 60;
export const OPEN_SECONDS = LIFETIME_SECONDS;

/** Every way a conversation can stop a run. `code` is the CLI's refusal code. */
export class ConversationStop extends Error {
  constructor(readonly code: string, readonly erased: boolean) {
    super(code);
    this.name = 'ConversationStop';
  }
}

export interface EngineDeps {
  /** Only a trusted runner may opt into receiving a protected field. */
  readonly validateDashboardValue?: DashboardValidator;
  readonly reuseVariable?: string;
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
  /** Only project-bound add and edit may ask for a sealed dashboard value. */
  readonly purpose: 'setup'|'add'|'edit';
  readonly transportId: string;
  readonly folder: string;
  readonly answers?: Readonly<Record<string, string>>;
  /** The agent's title and description of the work, kept with the conversation for later review (3m). Plain text. */
  readonly about?: ConversationAbout;
  /** Opt in explicitly. Never copy sealed setup notes or answers to the public listing. */
  readonly listing?: FlowListing;
  readonly writeRequest?: ConversationState['writeRequest'];
}

export const writeDigest = (request: ConversationState['writeRequest']) => request
  ? createHash('sha256').update(JSON.stringify(request)).digest('hex') : undefined;

/** Roll out encrypted, fragment-free navigation only on the paired staging deployment. */
export function conversationUrl(keepOrigin: string, state: LinkState, localRoot: EngineDeps['localRoot']): string {
  if (keepOrigin === sealedLinkOrigin) {
    const root = localRoot(state.orgId, state.userId);
    if (!root) throw new ConversationStop('CONVERSATION_LOCAL_KEY_MISSING', false);
    return keepOrigin + '/flow/conversation?f=' + sealedLocator(state, root);
  }
  return `${keepOrigin}/flow/conversation?f=${encodeURIComponent(state.id)}#k=${state.k}`;
}

/** A short fingerprint of the pin, which the page shows too, so the person can match the two. */
export function conversationFingerprint(k: string): string {
  const hex = unb64u(k).subarray(0, 6).toString('hex').toUpperCase();
  return hex.match(/.{4}/g)!.join('-');
}

/** Creates the conversation at the service and saves its recovery file before anything else can use it. */
export async function openConversation(deps: EngineDeps, input: OpenInput): Promise<ConversationState> {
  if (input.purpose !== 'setup' && (!input.projectId || !['add','edit'].includes(input.purpose))) throw new ConversationStop('CONVERSATION_UNAVAILABLE', false);
  const { writeRequest } = input;
  if (writeRequest && (writeRequest.action !== input.purpose || writeRequest.project !== input.projectId ||
      writeRequest.organization !== input.orgId)) throw new ConversationStop('CONVERSATION_UNAVAILABLE', false);
  const kLocal = deps.localRoot(input.orgId, input.userId);
  if (!kLocal) throw new ConversationStop('CONVERSATION_LOCAL_KEY_MISSING', false);
  const pair = newKeyPair();
  const startedAt = (deps.now ?? Date.now)();
  const created = await deps.api.create({
    cliPub: b64u(pair.publicKey), purpose: input.purpose, projectId: input.projectId, transportId: input.transportId,
    ...(input.listing ? { listing: input.listing } : {}),
    ...(writeRequest ? { writeDigest: writeDigest(writeRequest) } : {}),
  });
  // The deadlines are the CLI's own (MUST 9): the service's can only shorten them, and one that is not a date is refused.
  const serviceOpenBy = Date.parse(created.openBy);
  const serviceEndsAt = Date.parse(created.endsAt);
  if (!Number.isFinite(serviceOpenBy) || !Number.isFinite(serviceEndsAt) || serviceOpenBy <= startedAt || serviceEndsAt <= startedAt) {
    await deps.api.cancel(created.id).catch(() => undefined);
    throw new ConversationStop('CONVERSATION_UNAVAILABLE', false);
  }
  const endsAt = new Date(Math.min(serviceEndsAt, startedAt + LIFETIME_SECONDS * 1000)).toISOString();
  const openBy = new Date(Math.min(serviceOpenBy, Date.parse(endsAt), startedAt + OPEN_SECONDS * 1000)).toISOString();
  const pin = pinFor(created.id, pair.publicKey);
  const link: LinkState = {
    id: created.id, userId: input.userId, orgId: input.orgId, projectId: input.projectId ?? '', purpose: input.purpose,
    transportId: input.transportId, k: b64u(pin),
  };
  // Only a holder of K_local can write as the page: the service checks the page's proof against this hash.
  try {
    const hash = pageWriteHash(kLocal, created.id, pin);
    if (resolveKeepOrigin() === sealedLinkOrigin) {
      await deps.api.pageAuth(created.id, hash, { sealedLink: sealOpeningPin(link, kLocal), openBy });
    } else {
      await deps.api.pageAuth(created.id, hash);
    }
  } catch {
    await deps.api.cancel(created.id).catch(() => undefined);
    throw new ConversationStop('CONVERSATION_UNAVAILABLE', false);
  }
  // CAP-983 (spec 3o): with this run's handoff secret from pairing, tag the conversation for the tab that approved it.
  // The secret is dropped before the call; any failure only means the agent shows the link, as before.
  const opensInKeep = await (async (): Promise<boolean> => {
    const secret = takeHandoff(input.orgId, input.userId);
    if (!secret) return false;
    const tag = (() => {
      try { return b64u(handoffTag(secret, created.id, pair.publicKey)); }
      finally { clean(secret); }
    })();
    return (await deps.api.handoff(created.id, tag).catch(() => ({ opensInKeep: false }))).opensInKeep;
  })();
  const state: ConversationState = {
    v: 1, ...link, ...(writeRequest ? { writeRequest } : {}), cliPrivate: b64u(pair.privateKey),
    cliPub: b64u(pair.publicKey), pagePub: null, unlock: null, protection: null, openBy, endsAt,
    folder: input.folder, sent: 0, received: 0, peerAck: 0, outbox: [], goals: [], pending: null, answers: input.answers ?? {},
    secretSince: null, ...(input.about ? { about: input.about } : {}), ...(opensInKeep ? { opensInKeep: true } : {}),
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
  | { readonly kind: 'answer'; readonly question: PendingQuestion; readonly answer: AnswerBody; readonly secret?: true }
  | { readonly kind: 'ended'; readonly outcome: Outcome | 'expired'; readonly code?: string; readonly declined?: true }
  | { readonly kind: 'timeout' };

/** Where a run's captured output comes from (CAP-930): scrubbed, record-sized pieces, whole lines until `final`. */
export interface OutputSource { readonly take: (final: boolean) => readonly OutputChunk[] }

type CliKind = 'cli-hello' | 'turn' | 'end' | 'output';

/** One rerun's hold on a conversation: it has the lease until `release`. */
export class ConversationRun {
  private keys: SessionKeys | null = null;
  private output: { readonly source: OutputSource; readonly run: number } | null = null;
  /** CAP-930: this run's output from before the page's hello, kept in memory only. */
  private preHello: PendingOutput[] = [];

  private constructor(private readonly deps: EngineDeps, private current: ConversationState, private readonly lease: Lease, private readonly releaseLock: () => void) {}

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
    if (!stateExpired(state, now)) {
      if (state.secretSince !== null && !(now < Date.parse(state.secretSince) + SECRET_TURN_SECONDS * 1000)) return 'CONVERSATION_EXPIRED';
      return null;
    }
    const ends = Date.parse(state.endsAt);
    // Opening and total expiry can coincide. Preserve the unopened reason for recovery.
    return state.pagePub === null && Number.isFinite(ends) && (now < ends || Date.parse(state.openBy) <= ends)
      ? 'CONVERSATION_NOT_OPENED'
      : 'CONVERSATION_EXPIRED';
  }

  /** Takes the lease for one rerun. A second rerun gets CONVERSATION_LEASE_INVALID until this one releases it or it lapses. */
  static async start(deps: EngineDeps, picked: ConversationState, waitSeconds: number): Promise<ConversationRun> {
    // One run at a time on this machine, and the state re-read under the lock, so the counters never fork.
    const unlock = deps.store.lock(picked.userId, picked.id);
    if (unlock === null) throw new ConversationStop('CONVERSATION_LEASE_INVALID', false);
    try {
      const state = deps.store.load(picked.userId, picked.id);
      if (state === null) throw new ConversationStop('CONVERSATION_NOT_FOUND', true);
      const now = (deps.now ?? Date.now)();
      const late = ConversationRun.expiredCode(state, now);
      if (late !== null) {
        await ConversationRun.endUnleased(deps, state);
        throw new ConversationStop(late, true);
      }
      const lease = await deps.api.lease(state.id, waitSeconds).catch((error: unknown) => {
        if (error instanceof ConversationApiError) throw ConversationRun.fromApi(deps, state, error);
        throw error;
      });
      return new ConversationRun(deps, state, lease, unlock);
    } catch (error) {
      unlock();
      throw error;
    }
  }

  /** The end of a conversation this run can't post to: the service is told, and the key goes. */
  private static async endUnleased(deps: EngineDeps, state: ConversationState): Promise<void> {
    await deps.api.cancel(state.id).catch(() => undefined);
    deps.store.erase(state.userId, state.id);
  }

  /** A service refusal as a stop. An ended or expired conversation's recovery file goes. */
  private static fromApi(deps: EngineDeps, state: ConversationState, error: ConversationApiError): ConversationStop {
    const final = ['CONVERSATION_ENDED', 'CONVERSATION_EXPIRED', 'CONVERSATION_NOT_FOUND', 'CONVERSATION_PAGE_KEY_PINNED'].includes(error.code);
    if (final) deps.store.erase(state.userId, state.id);
    return new ConversationStop(error.code, final);
  }

  async release(): Promise<void> {
    try {
      await this.deps.api.release(this.current.id, this.lease.leaseId).catch(() => undefined);
    } finally {
      this.releaseLock();
    }
  }

  /** The record number the next send will use. */
  get nextNumber(): number { return this.current.sent + 1; }

  /** Seals one c2p record into `state`'s outbox, numbered after it. Nothing is saved or sent. */
  private sealInto(state: ConversationState, kind: CliKind, body: unknown, ackOverride?: number, key = this.sessionKeys().c2p): ConversationState {
    const n = state.sent + 1;
    const ack = ackOverride ?? state.received;
    if (ack >= 2 && (ack !== state.received || !state.receivedHash)) throw new ConversationStop('CONVERSATION_REFUSED', true);
    const acked = ack >= 2 ? { acked: unb64u(state.receivedHash!) } : {};
    const record = sealRecord(key, { id: state.id, direction: 'c2p', n, ack, kind, name: '', ...acked }, encodeBody(body));
    const outgoing: Outgoing = { n, ack, kind, record };
    return { ...state, sent: n, outbox: [...state.outbox, outgoing] };
  }

  /**
   * Seals one c2p record, persists it as unsent in the same save as `change` (so the state it describes and the
   * record can't be split by a crash), then posts it. A resend after a lost reply is harmless.
   */
  async send(kind: CliKind, body: unknown, change: (state: ConversationState) => ConversationState = (s) => s): Promise<number> {
    // CAP-930: what the run wrote so far goes first, so Keep reads it in the order it happened.
    if (kind !== 'output') await this.streamOutput(false);
    // Output was scrubbed (and split) in streamOutput; a second scrub here could grow a piece past MAX_PIECE_CHARS.
    const next = this.sealInto(change(this.current), kind, kind === 'output' ? body : scrubbedForKeep(body));
    this.save(next);
    await this.flush();
    return next.sent;
  }

  /**
   * CAP-930: this run's stdout and stderr go to Keep as sealed `output` records. `run` numbers the run in this
   * conversation, so Keep can tell one rerun's output from the next.
   */
  attachOutput(source: OutputSource): number {
    const run = (this.current.runs ?? 0) + 1;
    this.save({ ...this.current, runs: run });
    this.output = { source, run };
    return run;
  }

  /**
   * Sends the output captured so far (all of it when `final`). Before the page's hello there is no key to seal with,
   * so it waits in memory (scrubbed, the newest MAX_PENDING_CHARS kept) and goes out after the hello in this run.
   */
  async streamOutput(final: boolean): Promise<void> {
    if (this.output === null) return;
    const run = this.output.run;
    const fresh: PendingOutput[] = this.output.source.take(final).map((chunk) => ({ ...chunk, run }));
    if (!this.helloDone) {
      // Held in memory, never in the recovery file: the run's output can carry other tools' text, and the file holds
      // only what Capy wrote itself (the command and the link line, saved when the conversation opened).
      this.preHello = capPending([...this.preHello, ...fresh]);
      return;
    }
    const waiting = [...this.preHello, ...fresh];
    this.preHello = [];
    if (this.current.outputCut) {
      if (this.current.pendingOutput?.length) this.save({ ...this.current, pendingOutput: [] });
      return;
    }
    // The file's waiting lines first (from the open), then this run's. Only the file's are removed from the file.
    const all = [...(this.current.pendingOutput ?? []), ...waiting];
    for (const item of all) {
      // Scrubbed again with what this run knows (a waiting piece was scrubbed by an earlier run), then split, so no
      // record is over MAX_PIECE_CHARS after the scrub.
      const parts = pieces({ stream: item.stream, text: scrubbedOutput(item.text) });
      for (const [index, part] of parts.entries()) {
        const last = index === parts.length - 1;
        const done = (s: ConversationState): ConversationState => (last ? { ...s, pendingOutput: (s.pendingOutput ?? []).filter((p) => p !== item) } : s);
        // The conversation's output budget keeps room under the service's caps for every later turn and the end.
        const seq = (this.current.outputSeq ?? 0) + 1;
        const used = this.current.outputChars ?? 0;
        const room = MAX_CONVERSATION_OUTPUT_CHARS - used;
        const cut = seq >= MAX_CONVERSATION_OUTPUT_RECORDS || part.text.length > room;
        const text = cut ? [...part.text].slice(0, Math.max(0, Math.min(room, MAX_PIECE_CHARS) - CONVERSATION_CUT.length)).join('') + CONVERSATION_CUT : part.text;
        await this.send('output', { v: 1, run: item.run, seq, stream: item.stream, text },
          (s) => ({ ...done(s), outputSeq: seq, outputChars: used + text.length, ...(cut ? { outputCut: true, pendingOutput: [] } : {}) }));
        if (cut) return;
      }
    }
  }

  /** Posts every record not yet confirmed, in order. */
  async flush(): Promise<void> {
    for (const outgoing of this.current.outbox) {
      let stored: 'stored' | 'ended';
      try {
        stored = await this.deps.api.post(this.current.id, outgoing, this.lease.leaseId);
      } catch (error) {
        if (error instanceof ConversationApiError) throw ConversationRun.fromApi(this.deps, this.current, error);
        throw error;
      }
      this.save({ ...this.current, outbox: this.current.outbox.filter((o) => o.n !== outgoing.n) });
      if (stored === 'ended' && outgoing.kind !== 'end') {
        this.deps.store.erase(this.current.userId, this.current.id);
        throw new ConversationStop('CONVERSATION_ENDED', true);
      }
    }
  }

  /** Records a change to the conversation's own state (goals, the open question, answers) in the recovery file. */
  update(change: (state: ConversationState) => ConversationState): void {
    this.save(change(this.current));
  }

  /** Waits until `deadline` for the page, and returns the first thing that needs the caller. */
  async next(deadline: number): Promise<Event> {
    await this.streamOutput(false);
    await this.flush();
    for (;;) {
      const late = ConversationRun.expiredCode(this.current, this.now());
      if (late !== null) return this.finish({ kind: 'ended', outcome: 'expired', code: late }, true);
      const remaining = Math.min(deadline, Date.parse(this.current.endsAt)) - this.now();
      if (!Number.isFinite(remaining) || remaining <= 0) return { kind: 'timeout' };
      const read = await this.deps.api.read(this.current.id, this.current.received, Math.min(remaining, 25_000)).catch((error: unknown) => {
        if (error instanceof ConversationApiError) throw ConversationRun.fromApi(this.deps, this.current, error);
        throw error;
      });
      for (const record of read.records) {
        const event = record.kind === 'secret-answer'
          ? await this.dashboardAnswer(record) : await this.accept(record, read.pagePub);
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

  /**
   * Ends the conversation with an authenticated end record (MUST 8), then erases the recovery file. Before the hello
   * there is no key to seal with, and when the post fails the service is told instead: the key goes either way.
   * CAP-980: true when the page was sent the end record, false when it was not (the caller reports that, never drops it).
   */
  async end(outcome: Outcome, summary?: Readonly<Record<string, unknown>>, code?: string): Promise<boolean> {
    const body: EndBody = { v: 1, outcome, ...(code ? { code } : {}), ...(summary ? { summary } : {}) };
    try {
      if (!this.helloDone) {
        await this.deps.api.cancel(this.current.id).catch(() => undefined); // The service ends it either way: it expires.
        return false;
      }
      await this.send('end', body);
      return true;
    } catch {
      await this.deps.api.cancel(this.current.id).catch(() => undefined); // As above: a failed cancel still expires.
      return false;
    } finally {
      this.deps.store.erase(this.current.userId, this.current.id);
    }
  }

  /** A deadline passed while this run waited: the page gets an authenticated end, then the key goes. */
  private async finish(event: Event, erase: boolean): Promise<Event> {
    if (erase) {
      if (this.helloDone && event.kind === 'ended' && event.outcome === 'expired') await this.end('cancelled', undefined, event.code ?? 'CONVERSATION_EXPIRED');
      else await ConversationRun.endUnleased(this.deps, this.current);
    }
    return event;
  }

  // Keep redacts a secret-answer after acknowledgment. Persist only its
  // counters and ciphertext hash. A lost value must be entered again.
  private async dashboardAnswer(record:StoredRecord):Promise<Event> {
    const state = this.current;
    const question = state.pending;
    const validate = this.deps.validateDashboardValue;
    const names = question?.fields.map(field=>field.name).filter((name):name is string=>typeof name==='string') ?? [];
    if (!['add','edit'].includes(state.purpose) || !state.projectId || !state.pagePub || !state.secretSince ||
        question?.kind !== 'secret' || names.length !== question.fields.length || !names.length ||
        (!validate || names.length !== 1) ||
        record.direction !== 'p2c' || record.name !== '' || record.n < 2 ||
        !acceptNumber(state.received,record.n) || !acceptAck(state.peerAck,record.ack,state.sent) ||
        record.ack < question.n || (record.n >= 3 && !state.receivedHash)) return this.refuse();
    try {
      const prev = record.n >= 3 ? {prev:unb64u(state.receivedHash!)} : {};
      const plaintext = openRecord(this.sessionKeys().p2c,{id:state.id,direction:'p2c',n:record.n,
        ack:record.ack,kind:record.kind,name:'',...prev},record.record);
      const answer = (() => {
        try {
          if (state.purpose === 'add' && question.goal === 'existing' && this.deps.reuseVariable === names[0])
            return decodeSavedPick(plaintext, question.id, names[0]);
          return decodeDashboardAnswer(plaintext,question.id,names,validate);
        }
        finally { clean(plaintext); }
      })();
      this.save({...state,received:record.n,receivedHash:b64u(ackedHash(record.record)),peerAck:record.ack});
      return {kind:'answer',secret:true,question,answer};
    } catch { return this.refuse(); }
  }

  /** A record the service handed over. Anything that fails a check is a lying service: one generic failure. */
  private async accept(record: StoredRecord, pagePub: string | null): Promise<Event | null> {
    const s = this.current;
    if (record.direction !== 'p2c' || record.name !== '' || !acceptNumber(s.received, record.n)) return this.refuse();
    if (record.n === 1) return this.hello(record, pagePub);
    if (!acceptAck(s.peerAck, record.ack, s.sent)) return this.refuse();
    // From n = 3 a page record binds the hash of the page record before it, which is the one this CLI accepted last:
    // a record that follows another history than the one shown here (an answer swapped under a number) fails to open.
    if (record.n >= 3 && !s.receivedHash) return this.refuse();
    const prev = record.n >= 3 ? { prev: unb64u(s.receivedHash!) } : {};
    const checked = <T>(read: () => T) => {
      try { return read(); } catch { return undefined; }
    };
    const plaintext = checked(() => openRecord(this.sessionKeys().p2c, { id: s.id, direction: 'p2c', n: record.n, ack: record.ack, kind: record.kind, name: '', ...prev }, record.record));
    if (!plaintext) return this.refuse();
    const accepted = { ...s, received: record.n, receivedHash: b64u(ackedHash(record.record)), peerAck: record.ack };
    if (record.kind === 'end') {
      const end = checked(() => decodeEnd(plaintext));
      if (!end) return this.refuse();
      // A relay close alone cannot decline an effect. The authenticated page
      // must have seen the pending turn and stopped before its receipt.
      const declined = s.writeRequest && s.pending?.effect && record.ack >= s.pending.n && end.outcome === 'cancelled';
      this.save(accepted);
      this.deps.store.erase(s.userId, s.id);
      return { kind: 'ended', outcome: end.outcome, ...(declined ? { declined: true } : {}), ...(end.code ? { code: end.code } : {}) };
    }
    if (record.kind !== 'answer') { this.save(accepted); return null; }
    const answer = checked(() => decodeAnswer(plaintext));
    if (!answer) return this.refuse();
    const question = s.pending;
    // An answer to a question that is no longer open, or one sent before the page saw that question, is stale: counted, not used.
    if (question === null || answer.turn !== question.id || record.ack < question.n) { this.save(accepted); return null; }
    // Held, not saved: the caller's next `update` saves it with what the answer changes. A crash before then reads the
    // answer again, since the service keeps a record until the CLI acknowledges it.
    this.current = accepted;
    return { kind: 'answer', question, answer };
  }

  private async hello(record: StoredRecord, pagePub: string | null): Promise<Event | null> {
    const s = this.current;
    if (record.kind !== 'hello' || record.ack !== 0 || pagePub === null) return this.refuse();
    const ctx = this.ctx();
    const cliPub = unb64u(s.cliPub);
    const kAuth = this.kAuth();
    const verified = (() => {
      try {
        const page = unb64u(pagePub);
        const key = helloKey(this.pair(), 'cli', ctx, cliPub, page);
        const plaintext = openRecord(key, { id: s.id, direction: 'p2c', n: 1, ack: 0, kind: 'hello', name: '' }, record.record);
        const hello = decodeHello(plaintext, writeDigest(s.writeRequest));
        return tagsEqual(helloTag(kAuth, ctx, page, hello.unlock, hello.protection), unb64u(hello.tag))
          ? { page, hello } : null;
      } catch {
        return null;
      }
    })();
    if (!verified) return this.refuse();
    const { page, hello } = verified;
    // The page's point and the cli-hello are saved together: a crash between them would leave a conversation whose
    // first c2p record is not a cli-hello, which the page must refuse.
    const pinned: ConversationState = { ...s, pagePub, unlock: hello.unlock, protection: hello.protection, received: 1, peerAck: 0 };
    const body = { v: 1, tag: b64u(cliTag(kAuth, ctx, cliPub, page)), ...(s.about ? { about: s.about } : {}),
      ...(s.writeRequest ? { writeRequest: s.writeRequest } : {}) };
    const keys = sessionKeys(this.pair(), 'cli', kAuth, ctx, cliPub, page);
    this.save(this.sealInto(pinned, 'cli-hello', body, 1, keys.c2p));
    await this.flush();
    return { kind: 'hello' };
  }

  /** One generic failure for anything a lying service could cause. The conversation is cancelled and its key erased. */
  private async refuse(): Promise<never> {
    await this.deps.api.cancel(this.current.id).catch(() => undefined);
    this.deps.store.erase(this.current.userId, this.current.id);
    throw new ConversationStop('CONVERSATION_REFUSED', true);
  }
}

/**
 * CAP-980: what goes to Keep holds no plaintext. A note's text is the only free text the CLI sends there (it can
 * carry a refusal's message), so it is scrubbed of values and secret shapes. Questions, options, goals and the end
 * summary are names and choices Capy writes itself and go as they are: scrubbing them could turn an option's value
 * into `[redacted]` and send that back as the answer.
 */
export function scrubbedForKeep(body: unknown): unknown {
  const turn = (body as { turn?: { kind?: unknown; text?: unknown } } | null)?.turn;
  if (turn?.kind !== 'note' || typeof turn.text !== 'string') return body;
  const b = body as { turn: Record<string, unknown> };
  return { ...b, turn: { ...b.turn, text: scrub(turn.text) } };
}
