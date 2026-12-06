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

/**
 * Which device-grant endpoints a call talks to. `Keys` is the original `capy pair` flow (the approval happens in Keep
 * and sealed keys are picked up afterwards); `Session` is the sign-in-only flow for a machine that already holds its
 * keys (the approval happens on the identity provider's own device page, and nothing is transferred). Both flows answer
 * with the same shapes, so the authorize call, the single poll and the polling loop below are shared and only the
 * path differs.
 */
export enum DeviceGrantFlow {
  Keys = 'keys',
  Session = 'session',
}

const DEVICE_GRANT_PATHS: Readonly<Record<DeviceGrantFlow, { readonly authorize: string; readonly token: string }>> = {
  [DeviceGrantFlow.Keys]: { authorize: '/auth/device/authorize', token: '/auth/device/token' },
  [DeviceGrantFlow.Session]: { authorize: '/auth/device/session/authorize', token: '/auth/device/session/token' },
};

export interface DeviceAuthorizeResult {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

async function postJson<T>(url: string, body: Record<string, unknown>): Promise<{ ok: boolean; status: number; data: T & { error?: string; code?: string } }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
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

const HTTP_NOT_FOUND = 404;

function deviceGrantErrorCode(code: unknown): ErrorCode {
  return KNOWN_DEVICE_GRANT_CODES.get(code) ?? ERROR_CODES.AUTH_FAILED;
}

/**
 * Step 1 of `capy pair`.
 *
 * Keys flow: `POST /auth/device/authorize {public_key}`.
 * Session flow: `POST /auth/device/session/authorize {}` — no public key, nothing to seal to. A service without that
 * endpoint answers HTTP 404, which is surfaced as `PAIR_SESSION_UNSUPPORTED` (keyed off the status alone, never off
 * the body or message) so the caller can refuse rather than quietly start the Keep flow instead.
 */
export async function authorizeDevice(apiUrl: string, publicKey: string): Promise<DeviceAuthorizeResult>;
export async function authorizeDevice(apiUrl: string, publicKey: null, flow: DeviceGrantFlow.Session): Promise<DeviceAuthorizeResult>;
export async function authorizeDevice(apiUrl: string, publicKey: string | null, flow: DeviceGrantFlow = DeviceGrantFlow.Keys): Promise<DeviceAuthorizeResult> {
  const body = flow === DeviceGrantFlow.Session ? {} : { public_key: publicKey };
  const { ok, status, data } = await postJson<DeviceAuthorizeResult>(`${apiUrl}${DEVICE_GRANT_PATHS[flow].authorize}`, body);
  if (!ok && flow === DeviceGrantFlow.Session && status === HTTP_NOT_FOUND) {
    throw new CapyError(
      'This Capy service does not support signing in with `capy pair` on a machine that already has its keys.', // COPY-FLAG
      ERROR_CODES.PAIR_SESSION_UNSUPPORTED,
      { status },
    );
  }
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
}

export enum DeviceTokenPollStatus {
  Pending = 'pending',
  SlowDown = 'slow_down',
  Expired = 'expired',
  Denied = 'denied',
  Success = 'success',
}

export type DeviceTokenPoll =
  | { readonly status: DeviceTokenPollStatus.Pending | DeviceTokenPollStatus.SlowDown | DeviceTokenPollStatus.Expired | DeviceTokenPollStatus.Denied }
  | ({ readonly status: DeviceTokenPollStatus.Success } & DeviceTokenExchange);

export enum DeviceGrantWireStatus {
  Pending = 'pending',
  Denied = 'denied',
}

/** The RFC 8628 wire codes this module branches on — see file header. */
export enum Rfc8628Error {
  Pending = 'authorization_pending',
  SlowDown = 'slow_down',
  Expired = 'expired_token',
  Denied = 'access_denied',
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
  error?: string;
  token?: DeviceTokenExchange['token'];
  user?: DeviceTokenExchange['user'];
  organizations?: Organization[];
}

/** One `POST /auth/device/token` (or `/auth/device/session/token`) attempt. Never throws for the four expected polling states. */
export async function pollDeviceTokenOnce(apiUrl: string, deviceCode: string, flow: DeviceGrantFlow = DeviceGrantFlow.Keys): Promise<DeviceTokenPoll> {
  const { status: httpStatus, data } = await postJson<DeviceTokenResponseBody>(`${apiUrl}${DEVICE_GRANT_PATHS[flow].token}`, { device_code: deviceCode });

  // Success is a STRUCTURAL fact, never inferred from the HTTP status alone
  // (pending is ALSO 200): no `status` field, and a token actually arrived.
  if (data.status === undefined && data.token && data.user) {
    return { status: DeviceTokenPollStatus.Success, token: data.token, user: data.user, organizations: data.organizations ?? [] };
  }

  if (data.status === DeviceGrantWireStatus.Pending && data.code === Rfc8628Error.Pending) return { status: DeviceTokenPollStatus.Pending };
  if (data.status === DeviceGrantWireStatus.Pending && data.code === Rfc8628Error.SlowDown) return { status: DeviceTokenPollStatus.SlowDown };
  if (data.status === DeviceGrantWireStatus.Denied && data.code === Rfc8628Error.Expired) return { status: DeviceTokenPollStatus.Expired };
  if (data.status === DeviceGrantWireStatus.Denied && data.code === Rfc8628Error.Denied) return { status: DeviceTokenPollStatus.Denied };

  throw new CapyError(
    typeof data.error === 'string' ? data.error : 'Device token exchange failed',
    deviceGrantErrorCode(data.code),
    { status: httpStatus, code: data.code },
  );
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
  /** Which endpoints to poll — defaults to the original keys flow. */
  flow?: DeviceGrantFlow;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls the flow's token endpoint until success, expiry, or denial. Recursive
 * rather than a mutated loop counter — each tick is a fresh call with the
 * (possibly slow-down-bumped) interval, never a reassigned variable.
 */
export async function pollDeviceToken(apiUrl: string, deviceCode: string, opts: DevicePollOptions): Promise<DeviceTokenExchange> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const flow = opts.flow ?? DeviceGrantFlow.Keys;
  const deadline = now() + opts.timeoutMs;

  const tick = async (intervalMs: number): Promise<DeviceTokenExchange> => {
    if (now() >= deadline) {
      throw new CapyError('Device pairing expired before it was approved', ERROR_CODES.AUTH_FAILED, { reason: Rfc8628Error.Expired });
    }
    await sleep(intervalMs);
    const result = await pollDeviceTokenOnce(apiUrl, deviceCode, flow);
    switch (result.status) {
      case DeviceTokenPollStatus.Success:
        return result;
      case DeviceTokenPollStatus.Pending:
        return tick(intervalMs);
      case DeviceTokenPollStatus.SlowDown:
        return tick(intervalMs + 5000);
      case DeviceTokenPollStatus.Expired:
        throw new CapyError('Device pairing expired before it was approved', ERROR_CODES.AUTH_FAILED, { reason: Rfc8628Error.Expired });
      case DeviceTokenPollStatus.Denied:
        throw new CapyError('Device pairing was denied', ERROR_CODES.AUTH_FAILED, { reason: Rfc8628Error.Denied });
    }
  };

  return tick(opts.intervalMs);
}
