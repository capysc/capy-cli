/**
 * The sign-in-only flow of the device grant: the same authorize / poll / loop functions as `capy pair`'s keys flow,
 * pointed at `/auth/device/session/*`. The wire contract is identical, so these tests pin what differs (the paths, the
 * empty authorize body, HTTP 404 on authorize meaning "no such endpoint") and re-prove the pending / slow_down /
 * denied / expired / success mapping on the session token endpoint.
 *
 * `fetch` is replaced directly; every call is read back from the mock's own call log.
 */
import { describe, test, expect, jest, afterEach } from 'bun:test';
import {
  authorizeDevice,
  DeviceGrantFlow,
  DeviceGrantWireStatus,
  DeviceTokenPollStatus,
  pollDeviceToken,
  pollDeviceTokenOnce,
  Rfc8628Error,
} from '../../src/auth/deviceGrant';
import { CapyError, ERROR_CODES } from '../../src/types/index';

const originalFetch = globalThis.fetch;

interface FakeResponse {
  readonly status: number;
  readonly body: unknown;
}

/** Serves `responses` in order (holding on the last), and returns the mock so its call log can be read. */
function mockFetchSequence(responses: readonly FakeResponse[]): ReturnType<typeof jest.fn> {
  const iterator = responses[Symbol.iterator]();
  const last = responses[responses.length - 1];
  const fetchMock = jest.fn(async () => {
    const { value, done } = iterator.next();
    const next = done ? last : value;
    return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.body } as Response;
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function requestedUrl(fetchMock: ReturnType<typeof jest.fn>, call: number): string {
  return (fetchMock.mock.calls[call] as [string, RequestInit])[0];
}

function requestedBody(fetchMock: ReturnType<typeof jest.fn>, call: number): unknown {
  return JSON.parse(String((fetchMock.mock.calls[call] as [string, RequestInit])[1].body));
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const AUTHORIZE_BODY = {
  device_code: 'dc',
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://idp.example/device',
  verification_uri_complete: 'https://idp.example/device?user_code=ABCD-EFGH',
  expires_in: 600,
  interval: 5,
};

const SUCCESS_BODY = {
  token: { access_token: 'jwt', refresh_token: 'rt', expires_in: 600 },
  user: { id: 'user_1', email: 'a@b.com', first_name: null, last_name: null },
  organizations: [{ id: 'org_1', workos_org_id: 'wo_1', name: 'Acme' }],
};

describe('authorizeDevice, session flow', () => {
  test('posts an empty JSON body to /auth/device/session/authorize and returns the same result shape', async () => {
    const fetchMock = mockFetchSequence([{ status: 200, body: AUTHORIZE_BODY }]);
    const result = await authorizeDevice('https://api.example', null, DeviceGrantFlow.Session);
    expect(requestedUrl(fetchMock, 0)).toBe('https://api.example/auth/device/session/authorize');
    expect(requestedBody(fetchMock, 0)).toEqual({});
    expect(result).toEqual(AUTHORIZE_BODY);
  });

  test('the keys flow is unchanged: /auth/device/authorize with the public key', async () => {
    const fetchMock = mockFetchSequence([{ status: 200, body: AUTHORIZE_BODY }]);
    await authorizeDevice('https://api.example', 'pubkey');
    expect(requestedUrl(fetchMock, 0)).toBe('https://api.example/auth/device/authorize');
    expect(requestedBody(fetchMock, 0)).toEqual({ public_key: 'pubkey' });
  });

  test('HTTP 404 means the service has no session endpoint: REMOTE_SIGN_IN_UNSUPPORTED, whatever the body says', async () => {
    mockFetchSequence([{ status: 404, body: { error: 'anything at all, reworded', code: 'SOMETHING_ELSE' } }]);
    const error = await authorizeDevice('https://api.example', null, DeviceGrantFlow.Session).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CapyError);
    expect((error as CapyError).code).toBe(ERROR_CODES.REMOTE_SIGN_IN_UNSUPPORTED);
  });

  test('HTTP 404 with no JSON body at all is the same refusal', async () => {
    const fetchMock = jest.fn(async () => ({ ok: false, status: 404, json: async () => { throw new Error('not json'); } } as unknown as Response));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const error = await authorizeDevice('https://api.example', null, DeviceGrantFlow.Session).catch((err: unknown) => err);
    expect((error as CapyError).code).toBe(ERROR_CODES.REMOTE_SIGN_IN_UNSUPPORTED);
  });

  test('another failure status keeps the existing mapping: not REMOTE_SIGN_IN_UNSUPPORTED', async () => {
    mockFetchSequence([{ status: 502, body: { error: 'boom', code: 'SOME_UNKNOWN_CODE' } }]);
    const error = await authorizeDevice('https://api.example', null, DeviceGrantFlow.Session).catch((err: unknown) => err);
    expect((error as CapyError).code).toBe(ERROR_CODES.AUTH_FAILED);
  });

  test('a 404 on the keys flow is not reinterpreted: the session code belongs to the session flow only', async () => {
    mockFetchSequence([{ status: 404, body: {} }]);
    const error = await authorizeDevice('https://api.example', 'pubkey').catch((err: unknown) => err);
    expect((error as CapyError).code).toBe(ERROR_CODES.AUTH_FAILED);
  });
});

describe('pollDeviceTokenOnce, session flow', () => {
  test('posts {device_code} to /auth/device/session/token', async () => {
    const fetchMock = mockFetchSequence([{ status: 200, body: { status: DeviceGrantWireStatus.Pending, code: Rfc8628Error.Pending } }]);
    await pollDeviceTokenOnce('https://api.example', 'dc', DeviceGrantFlow.Session);
    expect(requestedUrl(fetchMock, 0)).toBe('https://api.example/auth/device/session/token');
    expect(requestedBody(fetchMock, 0)).toEqual({ device_code: 'dc' });
  });

  test('the keys flow still polls /auth/device/token', async () => {
    const fetchMock = mockFetchSequence([{ status: 200, body: { status: DeviceGrantWireStatus.Pending, code: Rfc8628Error.Pending } }]);
    await pollDeviceTokenOnce('https://api.example', 'dc');
    expect(requestedUrl(fetchMock, 0)).toBe('https://api.example/auth/device/token');
  });

  test('maps pending (HTTP 200)', async () => {
    mockFetchSequence([{ status: 200, body: { status: DeviceGrantWireStatus.Pending, code: Rfc8628Error.Pending } }]);
    expect((await pollDeviceTokenOnce('https://api.example', 'dc', DeviceGrantFlow.Session)).status).toBe(DeviceTokenPollStatus.Pending);
  });

  test('maps slow_down (HTTP 200)', async () => {
    mockFetchSequence([{ status: 200, body: { status: DeviceGrantWireStatus.Pending, code: Rfc8628Error.SlowDown } }]);
    expect((await pollDeviceTokenOnce('https://api.example', 'dc', DeviceGrantFlow.Session)).status).toBe(DeviceTokenPollStatus.SlowDown);
  });

  test('maps denied (HTTP 400)', async () => {
    mockFetchSequence([{ status: 400, body: { status: DeviceGrantWireStatus.Denied, code: Rfc8628Error.Denied } }]);
    expect((await pollDeviceTokenOnce('https://api.example', 'dc', DeviceGrantFlow.Session)).status).toBe(DeviceTokenPollStatus.Denied);
  });

  test('maps expired (HTTP 400)', async () => {
    mockFetchSequence([{ status: 400, body: { status: DeviceGrantWireStatus.Denied, code: Rfc8628Error.Expired } }]);
    expect((await pollDeviceTokenOnce('https://api.example', 'dc', DeviceGrantFlow.Session)).status).toBe(DeviceTokenPollStatus.Expired);
  });

  test('success is the exchange shape with no status field', async () => {
    mockFetchSequence([{ status: 200, body: SUCCESS_BODY }]);
    const result = await pollDeviceTokenOnce('https://api.example', 'dc', DeviceGrantFlow.Session);
    expect(result.status).toBe(DeviceTokenPollStatus.Success);
    if (result.status !== DeviceTokenPollStatus.Success) throw new Error('expected success');
    expect(result.user.email).toBe('a@b.com');
  });
});

describe('pollDeviceToken, session flow', () => {
  const noWait = { sleep: async () => {}, now: () => 0 };

  test('keeps polling the session endpoint through pending, then slows down by 5s, then succeeds', async () => {
    const fetchMock = mockFetchSequence([
      { status: 200, body: { status: DeviceGrantWireStatus.Pending, code: Rfc8628Error.Pending } },
      { status: 200, body: { status: DeviceGrantWireStatus.Pending, code: Rfc8628Error.SlowDown } },
      { status: 200, body: SUCCESS_BODY },
    ]);
    const sleeps = jest.fn(async (_ms: number) => {});
    const result = await pollDeviceToken('https://api.example', 'dc', {
      intervalMs: 1000,
      timeoutMs: 600000,
      flow: DeviceGrantFlow.Session,
      sleep: sleeps,
      now: noWait.now,
    });
    expect(result.user.id).toBe('user_1');
    expect(fetchMock.mock.calls.map((call) => (call as [string, RequestInit])[0])).toEqual([
      'https://api.example/auth/device/session/token',
      'https://api.example/auth/device/session/token',
      'https://api.example/auth/device/session/token',
    ]);
    expect(sleeps.mock.calls.map((call) => call[0])).toEqual([1000, 1000, 6000]);
  });

  test('a terminal denial throws AUTH_FAILED with the access_denied reason', async () => {
    mockFetchSequence([{ status: 400, body: { status: DeviceGrantWireStatus.Denied, code: Rfc8628Error.Denied } }]);
    const error = await pollDeviceToken('https://api.example', 'dc', { intervalMs: 1, timeoutMs: 1000, flow: DeviceGrantFlow.Session, ...noWait })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CapyError);
    expect((error as CapyError).code).toBe(ERROR_CODES.AUTH_FAILED);
    expect((error as CapyError).details).toEqual({ reason: Rfc8628Error.Denied });
  });

  test('without a flow option it still polls the keys endpoint', async () => {
    const fetchMock = mockFetchSequence([{ status: 200, body: SUCCESS_BODY }]);
    await pollDeviceToken('https://api.example', 'dc', { intervalMs: 1, timeoutMs: 1000, ...noWait });
    expect(requestedUrl(fetchMock, 0)).toBe('https://api.example/auth/device/token');
  });
});
