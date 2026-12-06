/**
 * `capy pair` decides its mode from the key files on this machine:
 *
 *   - a usable local organization key on disk -> sign-in-only: the session device grant
 *     (`/auth/device/session/*`), the account confirmation, the session install, and nothing else — no public key, no
 *     sealed pickup, no key written, no `PAIR_NO_KEYS`;
 *   - no usable local key -> the existing Keep flow, unchanged.
 *
 * Unlike `pairCommand.test.ts`, `globalConfig` is NOT mocked: `os.homedir()` points at a temp directory, so the mode
 * decision reads real key files that the real `saveLocalRoot` / `writeOrgKeyFileRaw` wrote. Everything that talks to
 * the network or the terminal (`deviceGrant`, `AuthService`, `ServiceClient`, the account prompt, the QR) is mocked and
 * read back through the mocks' own call logs. `crypto/pairCrypto.ts` stays real, as in `pairCommand.test.ts`.
 */
import { mock, jest, describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { webcrypto } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import { CapyError, ERROR_CODES } from '../../src/types/index';
import { PAIR_AAD, type PairEnvelope } from '../../src/crypto/pairCrypto';
import type { PairingPayload } from '../../src/crypto/pairingPayload';

const tempHome = mkdtempSync(join(require('os').tmpdir(), 'capy-pair-session-'));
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
const KEYS_AUTHORIZE = { device_code: 'device-k', user_code: 'ABCD-EFGH', verification_uri: 'https://x/verify', expires_in: 600, interval: 5 };

/** Puts a usable `local.key` + `key.enc` for org-123 / user-456 on this (temp) machine, via the real writers. */
function holdLocalKeys(): void {
  saveLocalRoot('org-123', Buffer.alloc(32, 7), USER.id);
  writeOrgKeyFileRaw('org-123', KEY_ENC, USER.id);
}

/** Every file under the capy home, relative, so "nothing was written or rewritten" is a comparison of two listings. */
function listFiles(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)).map((child) => join(entry.name, child)) : [entry.name]);
}

async function sealAsBrowser(payload: PairingPayload, recipientPublicKeyRaw: Buffer): Promise<string> {
  const recipientKey = await webcrypto.subtle.importKey('raw', recipientPublicKeyRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const epkRaw = Buffer.from(await webcrypto.subtle.exportKey('raw', ephemeral.publicKey));
  const sharedBits = await webcrypto.subtle.deriveBits({ name: 'ECDH', public: recipientKey }, ephemeral.privateKey, 256);
  const hkdfKeyMaterial = await webcrypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const aesKey = await webcrypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('capy:pair:v1') },
    hkdfKeyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ctBuf = Buffer.from(await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: PAIR_AAD, tagLength: 128 },
    aesKey,
    new TextEncoder().encode(JSON.stringify(payload)),
  ));
  const envelope: PairEnvelope = { v: 1, epk: epkRaw.toString('base64url'), iv: Buffer.from(iv).toString('base64url'), ct: ctBuf.toString('base64url') };
  return JSON.stringify(envelope);
}

function captureStdio(): { stdout: () => string; stderr: () => string; restore: () => void } {
  const log = spyOn(console, 'log').mockImplementation((() => {}) as any);
  const err = spyOn(console, 'error').mockImplementation((() => {}) as any);
  const joined = (calls: unknown[][]): string => calls.map((args) => args.join(' ') + '\n').join('');
  return {
    stdout: () => joined(log.mock.calls as unknown[][]),
    stderr: () => joined(err.mock.calls as unknown[][]),
    restore: () => {
      log.mockRestore();
      err.mockRestore();
    },
  };
}

async function withCapturedIo(run: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const io = captureStdio();
  try {
    await run();
    return { stdout: io.stdout(), stderr: io.stderr() };
  } finally {
    io.restore();
  }
}

spyOn(process, 'exit').mockImplementation(((code?: number) => {
  throw new Error(`process.exit:${code}`);
}) as any);

describe('capy pair, sign-in-only mode (a usable local key is on this machine)', () => {

  beforeEach(() => {
    jest.clearAllMocks();
    rmSync(getGlobalCapyDir(), { recursive: true, force: true });
    mockConfirmPairAccount.mockResolvedValue(true);
    mockAuthorizeDevice.mockResolvedValue(SESSION_AUTHORIZE);
    mockPollDeviceToken.mockResolvedValue(EXCHANGE);
    mockInstallDeviceGrantSession.mockResolvedValue({ success: true, organization_id: 'org-123', user_id: USER.id });
    mockRenderTerminalQr.mockReturnValue(null);
    holdLocalKeys();
  });

  afterEach(() => {
    rmSync(getGlobalCapyDir(), { recursive: true, force: true });
  });

  test('calls the session endpoints with no public key, installs the session, never picks up keys, and reports mode "session" under --json', async () => {
    const filesBefore = listFiles(getGlobalCapyDir());
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));

    expect(mockAuthorizeDevice).toHaveBeenCalledTimes(1);
    expect(mockAuthorizeDevice).toHaveBeenCalledWith(API_URL, null, 'session');

    expect(mockPollDeviceToken).toHaveBeenCalledTimes(1);
    const [pollApi, pollDeviceCode, pollOptions] = mockPollDeviceToken.mock.calls[0] as [string, string, { flow: string; intervalMs: number; timeoutMs: number }];
    expect(pollApi).toBe(API_URL);
    expect(pollDeviceCode).toBe('device-s');
    expect(pollOptions).toEqual({ flow: 'session', intervalMs: 5000, timeoutMs: 600000 });

    expect(mockConfirmPairAccount).toHaveBeenCalledWith('mike@example.com', true);
    expect(mockInstallDeviceGrantSession).toHaveBeenCalledTimes(1);
    expect(mockInstallDeviceGrantSession).toHaveBeenCalledWith(EXCHANGE.token, EXCHANGE.user, EXCHANGE.organizations);

    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
    expect(mockSetTokenProvider).not.toHaveBeenCalled();
    expect(listFiles(getGlobalCapyDir())).toEqual(filesBefore);
    expect(readLocalRoot('org-123', USER.id)?.equals(Buffer.alloc(32, 7))).toBe(true);

    expect(JSON.parse(stdout)).toEqual({ ok: true, mode: 'session', user_id: 'user-456', paired: [] });
  });

  test('shows the identity provider link (the complete one) in the --json handoff, not a Keep link', async () => {
    const { stderr } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));
    const handoff = JSON.parse(stderr);
    expect(handoff.event).toBe('pairing_required');
    expect(handoff.approval_url).toBe('https://idp.example/device?user_code=WXYZ-1234');
    expect(handoff.user_code).toBe('WXYZ-1234');
    expect(existsSync(handoff.qr.file)).toBe(false);
  });

  test('falls back to verification_uri when the service sends no complete link', async () => {
    mockAuthorizeDevice.mockResolvedValue({ ...SESSION_AUTHORIZE, verification_uri_complete: undefined });
    const { stderr } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));
    expect(JSON.parse(stderr).approval_url).toBe('https://idp.example/device');
  });

  test('human mode uses the existing presentation: code, masked link, QR of the full link', async () => {
    const { stdout } = await withCapturedIo(() => pairCommand({ apiUrl: API_URL }));
    expect(stdout).toContain('WXYZ-1234');
    expect(stdout).toContain('https://idp.example/device?…');
    expect(stdout).toContain('Run with --json to print the full link.');
    expect(stdout).not.toContain('user_code=WXYZ-1234');
    expect(stdout).toContain('Signed in as mike@example.com.');
    expect(mockRenderTerminalQr).toHaveBeenCalledWith('https://idp.example/device?user_code=WXYZ-1234');
    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
  });

  test('finishes successfully with no PAIR_NO_KEYS even though the service holds no sealed keys for this account', async () => {
    mockPickupDevicePairing.mockRejectedValue(new CapyError('no pairing', ERROR_CODES.PAIRING_NOT_FOUND));
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));
    expect(JSON.parse(stdout).ok).toBe(true);
    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
  });

  test('--force changes nothing in this mode: still sign-in-only, no key is touched', async () => {
    const filesBefore = listFiles(getGlobalCapyDir());
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, force: true, apiUrl: API_URL }));
    expect(JSON.parse(stdout).mode).toBe('session');
    expect(mockAuthorizeDevice).toHaveBeenCalledWith(API_URL, null, 'session');
    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
    expect(listFiles(getGlobalCapyDir())).toEqual(filesBefore);
  });

  test('answering No at the account confirmation installs nothing and refuses with a code', async () => {
    mockConfirmPairAccount.mockResolvedValue(false);
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ json: true, apiUrl: API_URL })).rejects.toThrow();
    });
    expect(JSON.parse(stdout).code).toBe('AUTH_FAILED');
    expect(mockInstallDeviceGrantSession).not.toHaveBeenCalled();
    expect(mockAuthenticateSilent).not.toHaveBeenCalled();
    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
  });

  test('a service without the session endpoints refuses with PAIR_SESSION_UNSUPPORTED and does not start the Keep flow', async () => {
    mockAuthorizeDevice.mockRejectedValue(new CapyError('unsupported', ERROR_CODES.PAIR_SESSION_UNSUPPORTED, { status: 404 }));
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ json: true, apiUrl: API_URL })).rejects.toThrow();
    });
    expect(JSON.parse(stdout).code).toBe('PAIR_SESSION_UNSUPPORTED');
    expect(mockAuthorizeDevice).toHaveBeenCalledTimes(1);
    expect(mockAuthorizeDevice).toHaveBeenCalledWith(API_URL, null, 'session');
    expect(mockPollDeviceToken).not.toHaveBeenCalled();
    expect(mockInstallDeviceGrantSession).not.toHaveBeenCalled();
  });

  test('a denied or expired approval refuses with its code and installs nothing', async () => {
    mockPollDeviceToken.mockRejectedValue(new CapyError('Device pairing was denied', ERROR_CODES.AUTH_FAILED, { reason: 'access_denied' }));
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ json: true, apiUrl: API_URL })).rejects.toThrow();
    });
    expect(JSON.parse(stdout).code).toBe('AUTH_FAILED');
    expect(mockConfirmPairAccount).not.toHaveBeenCalled();
    expect(mockInstallDeviceGrantSession).not.toHaveBeenCalled();
  });

  test('falls back to authenticateSilent() when the session token has no scoped org yet', async () => {
    mockInstallDeviceGrantSession.mockResolvedValue({ success: true, organization_id: '', user_id: USER.id });
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));
    expect(mockAuthenticateSilent).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout).ok).toBe(true);
  });

  test('the legacy single-user layout (orgs/<org>/ with no users/ directory) counts as a local key', async () => {
    rmSync(getGlobalCapyDir(), { recursive: true, force: true });
    saveLocalRoot('org-legacy', Buffer.alloc(32, 3));
    writeOrgKeyFileRaw('org-legacy', KEY_ENC);
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));
    expect(JSON.parse(stdout).mode).toBe('session');
  });

  test('the decision does not depend on what the service or the link looks like', async () => {
    mockAuthorizeDevice.mockResolvedValue({ ...SESSION_AUTHORIZE, verification_uri: 'https://keep.capy.sc/device', verification_uri_complete: undefined });
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));
    expect(JSON.parse(stdout).mode).toBe('session');
    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
  });
});

describe('capy pair, keys mode (no usable local key on this machine)', () => {

  const capturedPublicKey = (): Buffer => {
    const [, publicKey] = mockAuthorizeDevice.mock.calls[0] as [string, string];
    return Buffer.from(publicKey, 'base64url');
  };
  const payload: PairingPayload = {
    v: 1,
    entries: [{ org_id: 'org-123', user_id: USER.id, k_local: Buffer.alloc(32, 5).toString('base64url'), key_enc: KEY_ENC }],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    rmSync(getGlobalCapyDir(), { recursive: true, force: true });
    mockConfirmPairAccount.mockResolvedValue(true);
    mockAuthorizeDevice.mockResolvedValue(KEYS_AUTHORIZE);
    mockPollDeviceToken.mockResolvedValue(EXCHANGE);
    mockInstallDeviceGrantSession.mockResolvedValue({ success: true, organization_id: 'org-123', user_id: USER.id });
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser(payload, capturedPublicKey()) }));
    mockRenderTerminalQr.mockReturnValue(null);
  });

  afterEach(() => {
    rmSync(getGlobalCapyDir(), { recursive: true, force: true });
  });

  test('an empty machine runs the Keep flow: authorize with a public key, Keep link, sealed pickup, keys written, mode "keys"', async () => {
    const { stdout, stderr } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));

    expect(mockAuthorizeDevice).toHaveBeenCalledTimes(1);
    const authorizeArgs = mockAuthorizeDevice.mock.calls[0] as unknown[];
    expect(authorizeArgs).toHaveLength(2);
    expect(authorizeArgs[0]).toBe(API_URL);
    expect(typeof authorizeArgs[1]).toBe('string');
    expect(capturedPublicKey()).toHaveLength(65);

    expect((mockPollDeviceToken.mock.calls[0] as [string, string, { flow: string }])[2].flow).toBe('keys');
    expect(JSON.parse(stderr).approval_url).toBe('https://keep.capy.sc/device?code=ABCD-EFGH');
    expect(mockPickupDevicePairing).toHaveBeenCalledWith('device-k');

    expect(JSON.parse(stdout)).toEqual({ ok: true, mode: 'keys', user_id: 'user-456', paired: [{ org_id: 'org-123', user_id: 'user-456' }] });
    expect(readLocalRoot('org-123', USER.id)?.equals(Buffer.alloc(32, 5))).toBe(true);
    expect(readFileSync(join(getGlobalCapyDir(), 'orgs', 'org-123', 'users', USER.id, 'key.enc'), 'utf8')).toBe(KEY_ENC);
  });

  test('a local.key without its key.enc is not a usable local key: still the Keep flow', async () => {
    saveLocalRoot('org-123', Buffer.alloc(32, 5), USER.id); // same value the sealed entry carries: no conflict
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, apiUrl: API_URL }));
    expect(JSON.parse(stdout).mode).toBe('keys');
    expect(mockPickupDevicePairing).toHaveBeenCalledTimes(1);
  });

  test('a corrupt local.key is not a usable local key: still the Keep flow', async () => {
    saveLocalRoot('org-123', Buffer.alloc(5, 7), USER.id);
    writeOrgKeyFileRaw('org-123', KEY_ENC, USER.id);
    const { stdout } = await withCapturedIo(() => pairCommand({ json: true, force: true, apiUrl: API_URL }));
    expect(JSON.parse(stdout).mode).toBe('keys');
  });

  test('still refuses with PAIR_NO_KEYS when the pickup holds nothing for the account', async () => {
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser({ v: 1, entries: [] }, capturedPublicKey()) }));
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ json: true, apiUrl: API_URL })).rejects.toThrow();
    });
    expect(JSON.parse(stdout).code).toBe('PAIR_NO_KEYS');
  });
});
