/**
 * `capy pair` device-grant client (CAP-684, docs/basic-pair.md).
 *
 * Mirrors how `authService.ts` already talks to `/auth/initiate` and
 * `/auth/exchange`: a plain `fetch`, not `ServiceClient` — these endpoints
 * are unauthenticated (there is no session yet; that's the point of device
 * grant), and `/auth/device/token` in particular is polled repeatedly and
 * expects a non-2xx response on every "not yet" tick. Routing that through
 * `ServiceClient.request` (which throws a `CapyError` on any non-2xx) would
 * force a try/catch around every poll instead of a plain discriminated
 * result — so this stays a sibling of `postJson`, not a `ServiceClient`
 * method.
 *
 * Server side: `service/src/routes/auth.ts` (`/device/authorize`,
 * `/device/token`) and `service/src/middleware/rateLimit.ts`
 * (`deviceGrantLimiter`), a proxy to WorkOS's own RFC 8628 device
 * authorization grant. `/auth/device/token`'s response is NOT distinguished
 * by HTTP status alone — a still-polling outcome (`authorization_pending`,
 * and `slow_down` from either WorkOS or the rate limiter tripping) is HTTP
 * 200 with `{status:'pending', code}`, matching the route's own convention
 * that polling is not an HTTP error; only a terminal outcome
 * (`expired_token`/`access_denied`) is HTTP 400 with `{status:'denied',
 * code}`. Success carries no `status` field at all — it is exactly
 * `/auth/exchange`'s response shape, structurally distinguishable from
 * "pending" by that field's absence. Every branch below keys off `status`
 * plus `code`, never off HTTP status or message text (cardinal Rule 5) —
 * `authorization_pending`/`slow_down`/`expired_token`/`access_denied` are
 * RFC 8628's own wire vocabulary, a fixed versioned protocol enum, the same
 * way an HTTP status code is.
 */
import type { ErrorCode, Organization } from '../types/index';
import { CapyError, ERROR_CODES } from '../types/index';
import { pairingDeviceInfo } from './pairing/deviceInfo';

export interface DeviceAuthorizeResult {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  readonly expires_at?: string;
  interval: number;
}

async function postJson<T>(url: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; status: number; data: T & { error?: string; code?: string } }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // Only the callers that ask for a bound send one; every other request is exactly as it was.
    ...(signal ? { signal } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  return { ok: res.ok, status: res.status, data };
}

/**
 * Codes this module will surface as-is on a thrown `CapyError`, rather than
 * collapsing to the generic `AUTH_FAILED` — the real set `/device/authorize`
 * and the non-polling branch of `/device/token` can send (`sendError`'s
 * `{error, code}` shape): a malformed request is `INVALID_FORMAT`, anything
 * else server-side is `AUTH_FAILED` itself. Anything outside this set is
 * either the RFC 8628 polling vocabulary (handled separately, never thrown)
 * or unrecognized, and falls back to `AUTH_FAILED` rather than trusting an
 * arbitrary server-supplied string as one of ours.
 */
const KNOWN_DEVICE_GRANT_CODES: ReadonlyMap<unknown, ErrorCode> = new Map([
  [ERROR_CODES.INVALID_FORMAT, ERROR_CODES.INVALID_FORMAT],
  [ERROR_CODES.AUTH_FAILED, ERROR_CODES.AUTH_FAILED],
]);

function deviceGrantErrorCode(code: unknown): ErrorCode {
  return KNOWN_DEVICE_GRANT_CODES.get(code) ?? ERROR_CODES.AUTH_FAILED;
}

/** What the pairing asks for (`auth/pairing/pairScope.ts`). `orgId`/`projectId` are hints: the approver's Keep session org decides. */
export interface DeviceAuthorizeScope {
  readonly mode: 'session' | 'transport';
  readonly orgId: string | null;
  readonly projectId: string | null;
  readonly signup: boolean;
}

/** The agent's display-only reason for pairing, shown on Keep's pairing page (title as heading, description below). */
export interface PairingIntent {
  readonly title?: string;
  readonly description?: string;
}

/**
 * `POST /auth/device/authorize {public_key, mode, org_id?, project_id?, is_signup?, intent_title?, intent_description?, device}` — step 1 of `capy pair`.
 * `device` (CAP-892) is this machine's name, system and client, shown on Keep's "Unlock Device" screen. Display only.
 */
export async function authorizeDevice(apiUrl: string, publicKey: string, scope: DeviceAuthorizeScope, intent: PairingIntent = {}): Promise<DeviceAuthorizeResult> {
  const { ok, status, data } = await postJson<DeviceAuthorizeResult>(`${apiUrl}/auth/device/authorize`, {
    public_key: publicKey,
    ...(intent.title ? { intent_title: intent.title } : {}),
    ...(intent.description ? { intent_description: intent.description } : {}),
    mode: scope.mode,
    ...(scope.orgId ? { org_id: scope.orgId } : {}),
    ...(scope.projectId ? { project_id: scope.projectId } : {}),
    ...(scope.signup ? { is_signup: true } : {}),
    // CAP-1063: this CLI sends device_id to co-decrypt, so Keep hands it a key file bound to this device alone.
    ...(scope.mode === 'transport' ? { key_binding: 'device' } : {}),
    device: pairingDeviceInfo(),
  });
  if (!ok) {
    throw new CapyError(
      typeof data.error === 'string' ? data.error : 'Failed to start device pairing',
      deviceGrantErrorCode(data.code),
      { status, code: data.code },
    );
  }
  return data;
}

export interface DeviceTokenExchange {
  token: { access_token: string | null; refresh_token: string; expires_in: number };
  user: { id: string; email: string; first_name: string | null; last_name: string | null };
  organizations: Organization[];
  /** The org Keep bound this pairing to: the approver's session org. Null from a service from before the binding. */
  pairedOrgId: string | null;
}

export enum DeviceTokenPollStatus {
  Pending = 'pending',
  SlowDown = 'slow_down',
  Expired = 'expired',
  Denied = 'denied',
  /** The account WorkOS approved is not the Keep approver, or not a member of the bound org: no session was handed over. */
  Forbidden = 'forbidden',
  /** Approved in Keep: the service wants the one-time code Keep showed the approver (CAP-877). */
  Confirm = 'confirm',
  /** Too many wrong codes: the service dropped the pairing. Nothing was handed over. */
  ConfirmationFailed = 'confirmation_failed',
  Success = 'success',
}

export type DeviceTokenPoll =
  | { readonly status: DeviceTokenPollStatus.Pending | DeviceTokenPollStatus.SlowDown | DeviceTokenPollStatus.Expired | DeviceTokenPollStatus.Denied | DeviceTokenPollStatus.Forbidden | DeviceTokenPollStatus.ConfirmationFailed }
  /**
   * Approved in Keep: the service wants the one-time code Keep showed the approver (CAP-877) before it hands anything
   * over. `mismatch` when a code was sent and was wrong. `attemptsLeft` is null from a service that did not say.
   */
  | { readonly status: DeviceTokenPollStatus.Confirm; readonly mismatch: boolean; readonly attemptsLeft: number | null }
  | ({ readonly status: DeviceTokenPollStatus.Success } & DeviceTokenExchange);

export enum DeviceGrantWireStatus {
  Pending = 'pending',
  Denied = 'denied',
  Confirm = 'confirm',
}

/** The RFC 8628 wire codes this module branches on — see file header. */
export enum Rfc8628Error {
  Pending = 'authorization_pending',
  SlowDown = 'slow_down',
  Expired = 'expired_token',
  Denied = 'access_denied',
  /** Capy's own, not RFC 8628's: the service refused the approving account for this pairing. */
  Forbidden = 'pairing_access_denied',
  /** Capy's own (CAP-877): approved in Keep, the code Keep showed the approver is needed. */
  ConfirmRequired = 'confirmation_required',
  /** Capy's own (CAP-877): the code sent was not the one Keep showed. */
  ConfirmMismatch = 'confirmation_mismatch',
  /** Capy's own (CAP-877): too many wrong codes, the pairing is gone. */
  ConfirmFailed = 'confirmation_failed',
}

/**
 * The shapes `/auth/device/token` actually answers with — see file header.
 * `status`/`code` cover the pending/denied polling shapes; `token`/`user`/
 * `organizations` cover the success shape (which carries no `status`).
 * Loosely typed on purpose: this is raw, unvalidated JSON off the wire.
 */
interface DeviceTokenResponseBody {
  status?: DeviceGrantWireStatus;
  code?: string;
  attempts_left?: unknown;
  error?: string;
  token?: DeviceTokenExchange['token'];
  user?: DeviceTokenExchange['user'];
  organizations?: Organization[];
  paired_org_id?: unknown;
}

/**
 * One `POST /auth/device/token` attempt. Never throws for the expected polling states.
 * `options.signal` bounds the request (`capy pair --wait` passes a timeout); without it the request is unbounded, as before.
 * `options.confirmationCode` is the one-time code Keep showed the approver, as the human typed it (CAP-877).
 */
export async function pollDeviceTokenOnce(apiUrl: string, deviceCode: string, options: { readonly signal?: AbortSignal; readonly confirmationCode?: string } = {}): Promise<DeviceTokenPoll> {
  const body = { device_code: deviceCode, ...(options.confirmationCode ? { confirmation_code: options.confirmationCode } : {}) };
  const { status: httpStatus, data } = await postJson<DeviceTokenResponseBody>(`${apiUrl}/auth/device/token`, body, options.signal);

  // Success is a STRUCTURAL fact, never inferred from the HTTP status alone
  // (pending is ALSO 200): no `status` field, and a token actually arrived.
  if (data.status === undefined && data.token && data.user) {
    return { status: DeviceTokenPollStatus.Success, token: data.token, user: data.user, organizations: data.organizations ?? [], pairedOrgId: typeof data.paired_org_id === 'string' && data.paired_org_id !== '' ? data.paired_org_id : null };
  }

  if (data.status === DeviceGrantWireStatus.Pending && data.code === Rfc8628Error.Pending) return { status: DeviceTokenPollStatus.Pending };
  if (data.status === DeviceGrantWireStatus.Pending && data.code === Rfc8628Error.SlowDown) return { status: DeviceTokenPollStatus.SlowDown };
  if (data.status === DeviceGrantWireStatus.Denied && data.code === Rfc8628Error.Expired) return { status: DeviceTokenPollStatus.Expired };
  if (data.status === DeviceGrantWireStatus.Denied && data.code === Rfc8628Error.Denied) return { status: DeviceTokenPollStatus.Denied };
  if (data.status === DeviceGrantWireStatus.Denied && data.code === Rfc8628Error.Forbidden) return { status: DeviceTokenPollStatus.Forbidden };
  if (data.status === DeviceGrantWireStatus.Confirm && (data.code === Rfc8628Error.ConfirmRequired || data.code === Rfc8628Error.ConfirmMismatch)) {
    const attemptsLeft = typeof data.attempts_left === 'number' && Number.isInteger(data.attempts_left) && data.attempts_left >= 0 ? data.attempts_left : null;
    return { status: DeviceTokenPollStatus.Confirm, mismatch: data.code === Rfc8628Error.ConfirmMismatch, attemptsLeft };
  }
  if (data.status === DeviceGrantWireStatus.Denied && data.code === Rfc8628Error.ConfirmFailed) return { status: DeviceTokenPollStatus.ConfirmationFailed };

  throw new CapyError(
    typeof data.error === 'string' ? data.error : 'Device token exchange failed',
    deviceGrantErrorCode(data.code),
    { status: httpStatus, code: data.code },
  );
}

/** Approved, but the one-time code Keep showed the approver was not given. Nothing was installed. */
export function pairCodeRequired(): CapyError {
  return new CapyError('Enter the code Keep showed after you approved. No session or keys were installed.', ERROR_CODES.PAIR_CODE_REQUIRED); // COPY-FLAG
}

/** Too many wrong codes: the service dropped the pairing. */
export function pairCodeFailed(): CapyError {
  return new CapyError('Too many wrong codes. This pairing was cancelled and nothing was installed. Start a new one.', ERROR_CODES.PAIR_CODE_FAILED); // COPY-FLAG
}

/** What the service said about the code so far, for whoever asks the human for it. */
export interface ConfirmationState {
  /** A code was sent and it was wrong. */
  readonly mismatch: boolean;
  readonly attemptsLeft: number | null;
}

/** The service refused the approving account for this pairing. Nothing was handed over or installed. */
export function pairAccessDenied(): CapyError {
  return new CapyError('This pairing was not approved in Keep by the account that signed in, or that account is no longer a member of the organization. No session or keys were installed.', ERROR_CODES.PAIR_ACCESS_DENIED); // COPY-FLAG
}

export interface DevicePollOptions {
  /** ms between polls; bumped by +5s on every `slow_down`, per RFC 8628. */
  intervalMs: number;
  /** Wall-clock budget in ms (from `expires_in`) before giving up as expired. */
  timeoutMs: number;
  /** Injectable for tests — defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests — defaults to `Date.now`. */
  now?: () => number;
  /**
   * Asks the human for the one-time code Keep shows once they approve (CAP-877), and again after a wrong one.
   * Without it, a pairing that needs the code is refused with PAIR_CODE_REQUIRED.
   */
  askConfirmationCode?: (state: ConfirmationState) => Promise<string>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls `/auth/device/token` until success, expiry, or denial. Recursive
 * rather than a mutated loop counter — each tick is a fresh call with the
 * (possibly slow-down-bumped) interval, never a reassigned variable.
 */
export async function pollDeviceToken(apiUrl: string, deviceCode: string, opts: DevicePollOptions): Promise<DeviceTokenExchange> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;

  // The code the human typed, once they have; sent with every poll after that.
  const tick = async (intervalMs: number, confirmationCode?: string): Promise<DeviceTokenExchange> => {
    if (now() >= deadline) {
      throw new CapyError('Device pairing expired before it was approved', ERROR_CODES.AUTH_FAILED, { reason: Rfc8628Error.Expired });
    }
    await sleep(intervalMs);
    const result = await pollDeviceTokenOnce(apiUrl, deviceCode, { confirmationCode });
    switch (result.status) {
      case DeviceTokenPollStatus.Success:
        return result;
      case DeviceTokenPollStatus.Pending:
        return tick(intervalMs, confirmationCode);
      case DeviceTokenPollStatus.SlowDown:
        return tick(intervalMs + 5000, confirmationCode);
      case DeviceTokenPollStatus.Confirm: {
        if (!opts.askConfirmationCode) throw pairCodeRequired();
        const typed = (await opts.askConfirmationCode({ mismatch: result.mismatch, attemptsLeft: result.attemptsLeft })).trim();
        if (!typed) throw pairCodeRequired();
        // The human just typed it: check it at once rather than a full interval later.
        return tick(0, typed);
      }
      case DeviceTokenPollStatus.ConfirmationFailed:
        throw pairCodeFailed();
      case DeviceTokenPollStatus.Expired:
        throw new CapyError('Device pairing expired before it was approved', ERROR_CODES.AUTH_FAILED, { reason: Rfc8628Error.Expired });
      case DeviceTokenPollStatus.Denied:
        throw new CapyError('Device pairing was denied', ERROR_CODES.AUTH_FAILED, { reason: Rfc8628Error.Denied });
      case DeviceTokenPollStatus.Forbidden:
        throw pairAccessDenied();
    }
  };

  return tick(opts.intervalMs);
}
