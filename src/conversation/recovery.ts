/**
 * The recovery file of a Keep conversation (CAP-921, spec 3m "Goals and checkpoints"): everything a later
 * `capy setup --wait` needs to carry on, sealed under this machine's K_local, owner-only. It is the conversation's
 * only checkpoint. The service holds none.
 *
 * It holds the conversation key pair, the context, the record counters and the goal ledger. It never holds an answer
 * to a secret question, a value or a token. It is deleted when the conversation ends, is cancelled or runs out
 * (Security doc MUST 10).
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getGlobalCapyDir } from '../config/globalConfig';
import { b64u, lp, unb64u } from '../crypto/conversationWire';
import type { Goal, Protection, Unlock } from './protocol';

const RECOVERY_INFO = 'capy.conv.c.v1/recovery';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
  readonly kind: 'form' | 'confirm';
  readonly fields: ReadonlyArray<Readonly<Record<string, unknown>>>;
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
  readonly peerAck: number;
  readonly outbox: readonly Outgoing[];
  readonly goals: readonly Goal[];
  readonly pending: PendingQuestion | null;
  /** The non-secret answers given so far, by the elicitation field name that asked them. */
  readonly answers: Readonly<Record<string, string>>;
  /** When the first secret turn was asked: the conversation ends 15 minutes later (Security doc F8). */
  readonly secretSince: string | null;
}

export interface RecoveryStore {
  readonly save: (state: ConversationState) => void;
  readonly load: (userId: string, id: string) => ConversationState | null;
  /** The open conversations of this user, newest first. */
  readonly list: (userId: string) => readonly ConversationState[];
  readonly erase: (userId: string, id: string) => void;
}

const keyFor = (kLocal: Buffer, id: string): Buffer => Buffer.from(hkdfSync('sha256', kLocal, Buffer.from(id, 'utf8'), RECOVERY_INFO, 32));
const aadFor = (id: string, orgId: string, userId: string): Buffer => lp(RECOVERY_INFO, id, orgId, userId);

/**
 * The store on disk. `localRoot` returns this machine's K_local for an org and user; without it nothing can be read,
 * which is the point: a copied recovery file is useless on another machine.
 */
export function fileRecoveryStore(localRoot: (orgId: string, userId: string) => Buffer | null, root: () => string = () => join(getGlobalCapyDir(), 'conversations')): RecoveryStore {
  const directory = (userId: string): string => join(root(), encodeURIComponent(userId));
  const pathOf = (userId: string, id: string): string => join(directory(userId), `${id}.json`);
  const seal = (state: ConversationState): string => {
    const kLocal = localRoot(state.orgId, state.userId);
    if (!kLocal) throw new Error('CONVERSATION_LOCAL_KEY_MISSING');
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
      if (!UUID.test(state.id)) throw new Error('CONVERSATION_INVALID');
      const dir = directory(state.userId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = pathOf(state.userId, state.id);
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, seal(state), { mode: 0o600 });
      renameSync(temporary, path);
    },
    load: (userId, id) => {
      if (!UUID.test(id)) return null;
      const path = pathOf(userId, id);
      return existsSync(path) ? open(readFileSync(path, 'utf8'), userId, id) : null;
    },
    list: (userId) => {
      const dir = directory(userId);
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
        .map((name) => open(readFileSync(join(dir, name), 'utf8'), userId, name.slice(0, -5)))
        .filter((state): state is ConversationState => state !== null)
        .sort((a, b) => Date.parse(b.endsAt) - Date.parse(a.endsAt));
    },
    erase: (userId, id) => {
      if (UUID.test(id)) rmSync(pathOf(userId, id), { force: true });
    },
  };
}

/** An in-memory store for tests. */
export function memoryRecoveryStore(): RecoveryStore & { readonly files: Map<string, ConversationState> } {
  const files = new Map<string, ConversationState>();
  const key = (userId: string, id: string): string => `${userId}/${id}`;
  return {
    files,
    save: (state) => { files.set(key(state.userId, state.id), JSON.parse(JSON.stringify(state)) as ConversationState); },
    load: (userId, id) => files.get(key(userId, id)) ?? null,
    list: (userId) => [...files.values()].filter((state) => state.userId === userId).sort((a, b) => Date.parse(b.endsAt) - Date.parse(a.endsAt)),
    erase: (userId, id) => { files.delete(key(userId, id)); },
  };
}
