/**
 * `capy --remote` signs in with the session device grant (`/auth/device/session/*`) and does nothing else: no public
 * key, no Keep link, no sealed pickup, no key file read or written. `capy pair` is the opposite and stays that way: it
 * always asks Keep for the keys, even on a machine that already holds some.
 *
 * `globalConfig` is NOT mocked: `os.homedir()` points at a temp directory, so "no key file was touched" is a comparison
 * of two real directory listings. Everything that talks to the network or the terminal (`deviceGrant`, `AuthService`,
 * `ServiceClient`, the account prompt, the QR) is mocked and read back through the mocks' own call logs.
 */
import { mock, jest, describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import { CapyError, ERROR_CODES } from '../../src/types/index';

const tempHome = mkdtempSync(join(require('os').tmpdir(), 'capy-remote-sign-in-'));
mock.module('os', () => {
  const actual = require('os');
  return { ...actual, homedir: () => tempHome };
});

const mockConfirmPairAccount = jest.fn();
mock.module('../../src/commands/pairAccountConfirmation', () => ({
  confirmPairAccount: mockConfirmPairAccount,
}));

const mockAuthorizeDevice = jest.fn();
const mockPollDeviceToken = jest.fn();
mock.module('../../src/auth/deviceGrant', () => ({
  authorizeDevice: mockAuthorizeDevice,
  pollDeviceToken: mockPollDeviceToken,
  DeviceGrantFlow: { Keys: 'keys', Session: 'session' },
}));

const mockInstallDeviceGrantSession = jest.fn();
const mockAuthenticateSilent = jest.fn();
const mockGetValidToken = jest.fn();
mock.module('../../src/auth/authService', () => ({
  AuthService: jest.fn().mockImplementation(() => ({
    installDeviceGrantSession: mockInstallDeviceGrantSession,
    authenticateSilent: mockAuthenticateSilent,
    getValidToken: mockGetValidToken,
  })),
}));

const mockSetTokenProvider = jest.fn();
const mockPickupDevicePairing = jest.fn();
mock.module('../../src/service/serviceClient', () => ({
  ServiceClient: jest.fn().mockImplementation(() => ({
    setTokenProvider: mockSetTokenProvider,
    pickupDevicePairing: mockPickupDevicePairing,
  })),
}));

const mockRenderTerminalQr = jest.fn();
mock.module('../../src/ui/terminalQr', () => ({ renderTerminalQr: mockRenderTerminalQr }));

const { saveLocalRoot, writeOrgKeyFileRaw, getGlobalCapyDir, readLocalRoot } = await import('../../src/config/globalConfig');
const { remoteSignInCommand } = await import('../../src/commands/remoteSignInCommand');
const { pairCommand } = await import('../../src/commands/pairCommand');

const API_URL = 'https://api.example';
const USER = { id: 'user-456', email: 'mike@example.com', first_name: null, last_name: null };
const EXCHANGE = {
  token: { access_token: 'jwt', refresh_token: 'rt', expires_in: 600 },
  user: USER,
  organizations: [{ id: 'org-123', workos_org_id: 'wo_1', name: 'Acme' }],
};
const KEY_ENC = JSON.stringify({ version: '2.0', org_id: 'org-123', encrypted_master_key: 'blob', wrapping_method: 'local_root', created_at: '2026-09-29T00:00:00.000Z' });

const SESSION_AUTHORIZE = {
  device_code: 'device-s',
  user_code: 'WXYZ-1234',
  verification_uri: 'https://idp.example/device',
  verification_uri_complete: 'https://idp.example/device?user_code=WXYZ-1234',
  expires_in: 600,
  interval: 5,
};

/** Puts a usable `local.key` + `key.enc` for org-123 / user-456 on this (temp) machine, via the real writers. */
function holdLocalKeys(): void {
  saveLocalRoot('org-123', Buffer.alloc(32, 7), USER.id);
  writeOrgKeyFileRaw('org-123', KEY_ENC, USER.id);
}

/** Every file under the capy home, relative, so "nothing was written" is a comparison of two listings. */
function listFiles(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)).map((child) => join(entry.name, child)) : [entry.name]);
}

interface Captured {
  readonly stdout: string;
  readonly stderr: string;
  readonly thrown: unknown;
}

/** Runs with console captured. A `process.exit` (mocked below to throw) is returned as `thrown`, not raised. */
async function capture(run: () => Promise<void>): Promise<Captured> {
  const log = spyOn(console, 'log').mockImplementation((() => {}) as any);
  const err = spyOn(console, 'error').mockImplementation((() => {}) as any);
  const joined = (calls: unknown[][]): string => calls.map((args) => args.join(' ') + '\n').join('');
  const thrown = await run().then(() => undefined, (error: unknown) => error);
  const result = { stdout: joined(log.mock.calls as unknown[][]), stderr: joined(err.mock.calls as unknown[][]), thrown };
  log.mockRestore();
  err.mockRestore();
  return result;
}

spyOn(process, 'exit').mockImplementation(((code?: number) => {
  throw new Error(`process.exit:${code}`);
}) as any);

beforeEach(() => {
  jest.clearAllMocks();
  rmSync(getGlobalCapyDir(), { recursive: true, force: true });
  mockConfirmPairAccount.mockResolvedValue(true);
  mockAuthorizeDevice.mockResolvedValue(SESSION_AUTHORIZE);
  mockPollDeviceToken.mockResolvedValue(EXCHANGE);
  mockInstallDeviceGrantSession.mockResolvedValue({ success: true, organization_id: 'org-123', user_id: USER.id });
  mockRenderTerminalQr.mockReturnValue(null);
});

afterEach(() => {
  rmSync(getGlobalCapyDir(), { recursive: true, force: true });
});

describe('capy --remote', () => {
  test('uses the session endpoints with no public key, installs the session, and never picks up or writes keys', async () => {
    holdLocalKeys();
    const filesBefore = listFiles(getGlobalCapyDir());

    const { stdout, thrown } = await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect(thrown).toBeUndefined();

    expect(mockAuthorizeDevice).toHaveBeenCalledTimes(1);
    expect(mockAuthorizeDevice).toHaveBeenCalledWith(API_URL, null, 'session');

    expect(mockPollDeviceToken).toHaveBeenCalledTimes(1);
    const [pollApi, pollDeviceCode, pollOptions] = mockPollDeviceToken.mock.calls[0] as [string, string, { flow: string; intervalMs: number; timeoutMs: number }];
    expect(pollApi).toBe(API_URL);
    expect(pollDeviceCode).toBe('device-s');
    expect(pollOptions).toEqual({ flow: 'session', intervalMs: 5000, timeoutMs: 600000 });

    expect(mockConfirmPairAccount).toHaveBeenCalledWith('mike@example.com', false);
    expect(mockInstallDeviceGrantSession).toHaveBeenCalledTimes(1);
    expect(mockInstallDeviceGrantSession).toHaveBeenCalledWith(EXCHANGE.token, EXCHANGE.user, EXCHANGE.organizations);

    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
    expect(mockSetTokenProvider).not.toHaveBeenCalled();
    expect(listFiles(getGlobalCapyDir())).toEqual(filesBefore);
    expect(readLocalRoot('org-123', USER.id)?.equals(Buffer.alloc(32, 7))).toBe(true);
    expect(stdout).toContain('Signed in as mike@example.com.');
  });

  test('works the same on a machine with no keys at all: it signs in and writes no key file', async () => {
    const { thrown } = await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect(thrown).toBeUndefined();
    expect(mockAuthorizeDevice).toHaveBeenCalledWith(API_URL, null, 'session');
    expect(mockInstallDeviceGrantSession).toHaveBeenCalledTimes(1);
    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
    expect(listFiles(getGlobalCapyDir())).toEqual([]);
  });

  test('shows the code, the masked link, and a QR of the full link', async () => {
    const { stdout } = await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect(stdout).toContain('WXYZ-1234');
    expect(stdout).toContain('https://idp.example/device?…');
    expect(stdout).not.toContain('user_code=WXYZ-1234');
    expect(mockRenderTerminalQr).toHaveBeenCalledWith('https://idp.example/device?user_code=WXYZ-1234');
  });

  test('the link line reads as a sign-in, not as a pairing approval', async () => {
    const remote = await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect(remote.stdout).toContain('Sign in from another device and confirm the following code below: https://idp.example/device?…');
    expect(remote.stdout).not.toContain('Approve on your other device:');
  });

  test('uses verification_uri when the service sends no complete link', async () => {
    mockAuthorizeDevice.mockResolvedValue({ ...SESSION_AUTHORIZE, verification_uri_complete: undefined });
    await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect(mockRenderTerminalQr).toHaveBeenCalledWith('https://idp.example/device');
  });

  test('a declined account confirmation installs nothing and exits 1', async () => {
    mockConfirmPairAccount.mockResolvedValue(false);
    const { thrown, stdout } = await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect((thrown as Error).message).toBe('process.exit:1');
    expect(mockInstallDeviceGrantSession).not.toHaveBeenCalled();
    expect(stdout).not.toContain('Signed in as');
  });

  test('a service without the session endpoint is refused with its code and never starts the Keep flow', async () => {
    mockAuthorizeDevice.mockRejectedValue(new CapyError('unsupported', ERROR_CODES.REMOTE_SIGN_IN_UNSUPPORTED, { status: 404 }));
    const { thrown } = await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect((thrown as Error).message).toBe('process.exit:1');
    expect(mockAuthorizeDevice).toHaveBeenCalledTimes(1);
    expect(mockPollDeviceToken).not.toHaveBeenCalled();
    expect(mockInstallDeviceGrantSession).not.toHaveBeenCalled();
  });

  test('a multi-org account with no org on the token is resolved the way every other command resolves it', async () => {
    mockInstallDeviceGrantSession.mockResolvedValue({ success: true, organization_id: undefined, user_id: USER.id });
    await capture(() => remoteSignInCommand({ apiUrl: API_URL }));
    expect(mockAuthenticateSilent).toHaveBeenCalledTimes(1);
  });
});

describe('capy pair on a machine that already holds keys', () => {
  test('still asks Keep for the keys: a public key is sent to the keys flow, never the session flow', async () => {
    holdLocalKeys();
    mockAuthorizeDevice.mockResolvedValue({ device_code: 'device-k', user_code: 'ABCD-EFGH', verification_uri: 'https://x/verify', expires_in: 600, interval: 5 });
    // Stop after the request has been made: this test is only about which flow was asked for.
    mockPollDeviceToken.mockRejectedValue(new CapyError('expired', ERROR_CODES.AUTH_FAILED));

    await capture(() => pairCommand({ json: true, apiUrl: API_URL }));

    expect(mockAuthorizeDevice).toHaveBeenCalledTimes(1);
    const args = mockAuthorizeDevice.mock.calls[0] as unknown[];
    expect(args).toHaveLength(2);
    expect(args[0]).toBe(API_URL);
    expect(typeof args[1]).toBe('string');
    expect((args[1] as string).length).toBeGreaterThan(0);
    const [, , pollOptions] = mockPollDeviceToken.mock.calls[0] as [string, string, { flow: string }];
    expect(pollOptions.flow).toBe('keys');
  });
});
