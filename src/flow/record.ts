/** What other commands may read about a flow. Public facts only: no link, sign-in, value or provider reply. */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGlobalCapyDir } from '../config/globalConfig';
import type { Goal } from '../conversation/protocol';
import { FlowRuntimeError } from '../errors/flowRuntimeError';

export enum FlowStatus {
  /** Waiting for the person to open Keep, approve the connector or sign in. */
  Person = 'waiting-for-person',
  Ready = 'ready',
  Working = 'working',
  Saved = 'saved',
  Declined = 'declined',
  Failed = 'failed',
  /** The process that ran the flow is gone. */
  Stopped = 'stopped',
}
/** What happened to the organization's own copy of a key that the flow was to save there. */
export enum OrganizationKey {
  Saved = 'saved', Replaced = 'replaced',
  /** The project was saved, and the organization has no key from this flow. */
  NotSaved = 'not_saved',
  /** The project was saved, and the organization still has what it had. */
  NotReplaced = 'not_replaced',
}
export type Leftover = Readonly<{ name: string; made: string }>;
export type FlowRecord = Readonly<{
  flow: string; owner: number; revision: number; status: FlowStatus; terminal: boolean;
  /** Null when no provider is involved. */
  connector: string | null; action: string; folder: string; conversation: string; steps: readonly Goal[];
  /** Names whose new credential is held encrypted on this computer until the person answers. */
  held: readonly string[];
  /** Names whose value the person gave in Keep. */
  entered?: readonly string[];
  /** The person left the automated steps to give the values themself. */
  manual?: true;
  /** How many times the person signed in with another account during the flow. */
  switched?: number;
  /** Credentials that may exist at the provider, though Capy never received them. */
  unconfirmed?: readonly Leftover[];
  /** Present only when the provider did not confirm the sign-out. */
  signedOut?: false;
  saved?: readonly string[];
  /** Credentials that exist at the provider and that Capy did not save. */
  leftover?: readonly Leftover[];
  /** Names whose value in Capy the person kept, in a flow that saves a key for the organization. */
  kept?: readonly string[];
  organizationKey?: OrganizationKey;
  code?: string;
  /** Why the organization didn't get the key. */
  reason?: string;
}>;
const fail = (code: string): never => { throw new FlowRuntimeError(code); };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const root = () => join(getGlobalCapyDir(), 'flows');
const folder = (flow: string) => uuid.test(flow) ? join(root(), flow) : fail('INVALID_FLOW');
const file = (flow: string) => join(folder(flow), 'public.json');
export const socketPath = (flow: string) => join(folder(flow), 'run');

const checked = (path: string) => {
  const info = lstatSync(path);
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0 &&
    realpathSync(path) === realpathSync(getGlobalCapyDir()) + path.slice(getGlobalCapyDir().length) ? path : fail('UNSAFE_FLOW_DIRECTORY');
};
/** Where a flow keeps new credentials, encrypted, until it ends. */
export const heldFolder = (flow: string) => join(checked(folder(flow)), 'held');
export function createFlowFolder(flow: string) {
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  checked(root());
  mkdirSync(folder(flow), { mode: 0o700 });
}
export function writeRecord(record: FlowRecord) {
  const target = file(record.flow);
  const next = target + '.' + randomUUID();
  writeFileSync(next, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  renameSync(next, target);
}
const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
export function readRecord(flow: string): FlowRecord {
  if (!existsSync(file(flow))) return fail('FLOW_NOT_FOUND');
  checked(folder(flow));
  const record = JSON.parse(readFileSync(file(flow), 'utf8')) as FlowRecord;
  return record.terminal || alive(record.owner) ? record : { ...record, status: FlowStatus.Stopped, terminal: true, code: 'FLOW_STOPPED' };
}
export const allRecords = (): readonly FlowRecord[] => existsSync(root())
  ? readdirSync(checked(root())).filter(name => uuid.test(name) && existsSync(file(name))).map(readRecord) : [];
