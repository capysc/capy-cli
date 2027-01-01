/**
 * The recovery file of a Keep conversation (CAP-921, spec 3m "Goals and checkpoints"): everything a later
 * `capy setup --wait` needs to carry on, sealed under this machine's K_local, owner-only. It is the conversation's
 * only checkpoint. The service holds none.
 *
 * It holds the conversation key pair, the context, the record counters and the goal ledger. It never holds an answer
 * to a secret question, a value or a token. It is deleted when the conversation ends, is cancelled or runs out
 * (Security doc MUST 10).
 */
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getGlobalCapyDir } from '../config/globalConfig';
import { b64u, lp, unb64u } from '../crypto/conversationWire';
import type { PendingOutput } from './outputStream';
import type { Goal, Protection, Unlock } from './protocol';

const RECOVERY_INFO = 'capy.conv.c.v1/recovery';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** User and org ids name folders: nothing that could climb out of them ('..', '/'). */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A file not written for this long belongs to a conversation that is over (it lasts at most an hour). */
const STALE_MS = 2 * 60 * 60 * 1000;
/** A run holds its lock for at most its wait plus the setup it runs. A lock older than this was left by a killed run. */
const LOCK_STALE_MS = 10 * 60 * 1000;

/** The deadline that has passed, if any. A date that is not a date counts as passed. */
export function stateExpired(state: Pick<ConversationState, 'endsAt' | 'openBy' | 'pagePub'>, now: number): boolean {
  const ends = Date.parse(state.endsAt);
  const openBy = Date.parse(state.openBy);
  return !Number.isFinite(ends) || now >= ends || (state.pagePub === null && (!Number.isFinite(openBy) || now >= openBy));
}

/** A record sealed and numbered but not yet confirmed stored by the service: resent as is on the next run. */
export interface Outgoing { readonly n: number; readonly ack: number; readonly kind: string; readonly record: string }

/** The question waiting for an answer in Keep. */
export interface PendingQuestion {
  readonly id: string;
  /** The c2p number of the record that carried it: an answer must acknowledge at least this (MUST 6). */
  readonly n: number;
  readonly goal: string;
  /** What the question asks, so a rerun that computes the same question does not send it twice. */
  readonly fingerprint: string;
  readonly kind: 'form' | 'confirm' | 'secret';
  readonly fields: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** The agent's own title and description of the work, cleaned like a note. Sent sealed in the cli-hello. */
export interface ConversationAbout {
  readonly title?: string;
  readonly description?: string;
}

export interface ConversationState {
  readonly v: 1;
  readonly id: string;
  readonly userId: string;
  readonly orgId: string;
  readonly projectId: string;
  readonly purpose: string;
  readonly transportId: string;
  /** base64url: the pin, the CLI's private scalar and public point, and the page's point once the hello pinned it. */
  readonly k: string;
  readonly cliPrivate: string;
  readonly cliPub: string;
  readonly pagePub: string | null;
  readonly unlock: Unlock | null;
  readonly protection: Protection | null;
  readonly openBy: string;
  readonly endsAt: string;
  /** The folder the conversation was opened in. `--wait` without `--flow` only picks one up from the same folder. */
  readonly folder: string;
  /** The last c2p number sealed, the last p2c number accepted, and the last ack the page sent. */
  readonly sent: number;
  readonly received: number;
  /** base64url ackedHash of the page record numbered `received` (after the hello): what the next CLI record binds. */
  readonly receivedHash?: string;
  readonly peerAck: number;
  readonly outbox: readonly Outgoing[];
  readonly goals: readonly Goal[];
  readonly pending: PendingQuestion | null;
  /** The non-secret answers given so far, by the elicitation field name that asked them. */
  readonly answers: Readonly<Record<string, string>>;
  /** When the first secret turn was asked: the conversation ends 15 minutes later (Security doc F8). */
  readonly secretSince: string | null;
  readonly about?: ConversationAbout;
  /** CAP-957: the last stop shown in Keep (code and message), so a rerun that hits the same stop doesn't repeat it. */
  readonly shownStop?: string;
  /**
   * CAP-983 (spec 3o): the service said the pairing tab is waiting, so Keep opens this conversation itself. The agent
   * still shows the link.
   */
  readonly opensInKeep?: boolean;
  /** CAP-977: the fingerprint of the question the human last answered, until a different question is asked or it is asked again on purpose. */
  readonly answered?: string;
  /** CAP-930: how many runs this conversation has had, and the last `output` record's sequence number. */
  readonly runs?: number;
  readonly outputSeq?: number;
  /** CAP-930: output characters sent in this conversation, and whether its output budget ran out. */
  readonly outputChars?: number;
  readonly outputCut?: boolean;
  /** CAP-930: scrubbed output written before the page's hello, sent once it has said hello. Never a value. */
  readonly pendingOutput?: readonly PendingOutput[];
  /** The files setup changed (paths and kinds), kept for the summary that follows the agent's findings. */
  readonly filesChanged?: readonly unknown[];
}

export interface RecoveryStore {
  readonly save: (state: ConversationState) => void;
  readonly load: (userId: string, id: string) => ConversationState | null;
  /** The open conversations of this user, newest first. */
  readonly list: (userId: string) => readonly ConversationState[];
  readonly erase: (userId: string, id: string) => void;
  /**
   * Holds this conversation for one run on this machine, so two runs can't seal different records under the same
   * number. Returns the release, or null when another run holds it. The service's lease is the second guard.
   */
  readonly lock: (userId: string, id: string) => (() => void) | null;
}

const keyFor = (kLocal: Buffer, id: string): Buffer => Buffer.from(hkdfSync('sha256', kLocal, Buffer.from(id, 'utf8'), RECOVERY_INFO, 32));
const aadFor = (id: string, orgId: string, userId: string): Buffer => lp(RECOVERY_INFO, id, orgId, userId);

/**
 * The store on disk. `localRoot` returns this machine's K_local for an org and user; without it nothing can be read,
 * which is the point: a copied recovery file is useless on another machine.
 */
export function fileRecoveryStore(
  localRoot: (orgId: string, userId: string) => Buffer | null,
  root: () => string = () => join(getGlobalCapyDir(), 'conversations'),
  now: () => number = Date.now,
): RecoveryStore {
  const directory = (userId: string): string => {
    if (!SAFE_ID.test(userId)) throw new FlowRuntimeError('CONVERSATION_INVALID');
    return join(root(), userId);
  };
  const pathOf = (userId: string, id: string): string => join(directory(userId), `${id}.json`);
  const seal = (state: ConversationState): string => {
    const kLocal = localRoot(state.orgId, state.userId);
    if (!kLocal) throw new FlowRuntimeError('CONVERSATION_LOCAL_KEY_MISSING');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyFor(kLocal, state.id), nonce);
    cipher.setAAD(aadFor(state.id, state.orgId, state.userId));
    const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(state), 'utf8')), cipher.final()]);
    return JSON.stringify({ v: 1, id: state.id, org_id: state.orgId, user_id: state.userId, created: new Date().toISOString(),
      sealed: b64u(Buffer.concat([nonce, body, cipher.getAuthTag()])) });
  };
  const open = (raw: string, userId: string, id: string): ConversationState | null => {
    try {
      const file = JSON.parse(raw) as Record<string, unknown>;
      if (file.v !== 1 || file.id !== id || file.user_id !== userId || typeof file.org_id !== 'string' || typeof file.sealed !== 'string') return null;
      const kLocal = localRoot(file.org_id, userId);
      if (!kLocal) return null;
      const sealed = unb64u(file.sealed);
      const decipher = createDecipheriv('aes-256-gcm', keyFor(kLocal, id), sealed.subarray(0, 12));
      decipher.setAAD(aadFor(id, file.org_id, userId));
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      const state = JSON.parse(Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]).toString('utf8')) as ConversationState;
      return state.v === 1 && state.id === id && state.userId === userId && state.orgId === file.org_id ? state : null;
    } catch {
      return null;
    }
  };
  return {
    save: (state) => {
      if (!UUID.test(state.id) || !SAFE_ID.test(state.orgId)) throw new FlowRuntimeError('CONVERSATION_INVALID');
      const dir = directory(state.userId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = pathOf(state.userId, state.id);
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, seal(state), { mode: 0o600 });
      renameSync(temporary, path);
    },
    load: (userId, id) => {
      if (!UUID.test(id) || !SAFE_ID.test(userId)) return null;
      const path = pathOf(userId, id);
      return existsSync(path) ? open(readFileSync(path, 'utf8'), userId, id) : null;
    },
    list: (userId) => {
      if (!SAFE_ID.test(userId)) return [];
      const dir = directory(userId);
      if (!existsSync(dir)) return [];
      const at = now();
      const live: ConversationState[] = [];
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const age = (() => { try { return at - statSync(path).mtimeMs; } catch { return 0; } })();
        // Leftovers of a killed save, and files no run has touched since their conversation must have ended (MUST 10).
        if (((name.endsWith('.tmp') || name.endsWith('.lock') || name.endsWith('.break')) && age > STALE_MS) || (name.endsWith('.json') && age > STALE_MS)) { rmSync(path, { force: true }); continue; }
        if (!name.endsWith('.json') || !UUID.test(name.slice(0, -5))) continue;
        const raw = (() => { try { return readFileSync(path, 'utf8'); } catch { return null; } })();
        const state = raw === null ? null : open(raw, userId, name.slice(0, -5));
        if (state === null) continue;
        if (stateExpired(state, at)) { rmSync(path, { force: true }); continue; }
        live.push(state);
      }
      return live.sort((a, b) => Date.parse(b.endsAt) - Date.parse(a.endsAt));
    },
    erase: (userId, id) => {
      if (UUID.test(id) && SAFE_ID.test(userId)) rmSync(pathOf(userId, id), { force: true });
    },
    lock: (userId, id) => {
      if (!UUID.test(id) || !SAFE_ID.test(userId)) return null;
      const dir = directory(userId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${id}.lock`);
      // The lock names its holder (pid and a random token): a lock whose process is gone is taken over at once, so a
      // wait the agent's tool killed never shuts out the next one.
      const token = `${process.pid}:${randomBytes(8).toString('hex')}`;
      const take = (): boolean => {
        try {
          const fd = openSync(path, 'wx', 0o600);
          try { writeFileSync(fd, token); } finally { closeSync(fd); }
          return true;
        } catch { return false; }
      };
      const holderGone = (): boolean => {
        let held: string;
        try { held = readFileSync(path, 'utf8'); } catch { return true; }
        const pid = Number(held.split(':')[0]);
        const age = (() => { try { return now() - statSync(path).mtimeMs; } catch { return 0; } })();
        if (age > LOCK_STALE_MS) return true;
        // No pid yet: another run is between creating the file and writing to it.
        if (!Number.isSafeInteger(pid) || pid <= 0) return age > 5_000;
        if (pid === process.pid) return false;
        try { process.kill(pid, 0); return false; } catch (error) { return (error as { code?: string }).code === 'ESRCH'; }
      };
      if (!take()) {
        if (!holderGone()) return null;
        // Break it only if it is still the lock we judged, so two runs breaking it at once can't both get in.
        const judged = (() => { try { return readFileSync(path, 'utf8'); } catch { return null; } })();
        const breaker = `${path}.${token}.break`;
        try { renameSync(path, breaker); } catch { return null; }
        const moved = (() => { try { return readFileSync(breaker, 'utf8'); } catch { return null; } })();
        rmSync(breaker, { force: true });
        if (moved !== judged || !take()) return null;
      }
      return () => {
        try { if (readFileSync(path, 'utf8') === token) rmSync(path, { force: true }); } catch { /* already gone */ }
      };
    },
  };
}

/** An in-memory store for tests. */
export function memoryRecoveryStore(): RecoveryStore & { readonly files: Map<string, ConversationState> } {
  const files = new Map<string, ConversationState>();
  const locks = new Set<string>();
  const key = (userId: string, id: string): string => `${userId}/${id}`;
  return {
    files,
    save: (state) => { files.set(key(state.userId, state.id), JSON.parse(JSON.stringify(state)) as ConversationState); },
    load: (userId, id) => files.get(key(userId, id)) ?? null,
    list: (userId) => [...files.values()].filter((state) => state.userId === userId).sort((a, b) => Date.parse(b.endsAt) - Date.parse(a.endsAt)),
    erase: (userId, id) => { files.delete(key(userId, id)); },
    lock: (userId, id) => {
      if (locks.has(key(userId, id))) return null;
      locks.add(key(userId, id));
      return () => { locks.delete(key(userId, id)); };
    },
  };
}
