/**
 * `capy pair` (CAP-684) at the command level.
 *
 * `AuthService`/`ServiceClient`/`deviceGrant` are mocked (same shape
 * `inviteCommand.test.ts` uses for the first two); `crypto/pairCrypto.ts`
 * is left REAL, so the ECDH key pair `pairCommand` generates internally is
 * exercised for real — the mocked `pickupDevicePairing` seals a payload to
 * whatever public key the command actually sent to `authorizeDevice`, read
 * back from `mockAuthorizeDevice.mock.calls` (the mock's own call log,
 * never a variable this file assigns to itself), using a WebCrypto seal
 * that stands in for Keep's browser JS — the same construction
 * `tests/crypto/pairCrypto.test.ts` uses. That is what proves the wiring
 * end-to-end rather than just each piece in isolation.
 */
import { mock, jest, describe, test, expect, beforeEach, spyOn } from 'bun:test';
import { webcrypto } from 'crypto';
import { encryptMasterKey, masterKeyAAD } from '../../src/crypto/keyManager';
import { deriveLocalInnerKey } from '../../src/crypto/localKeyRoot';
import { CapyError, ERROR_CODES } from '../../src/types/index';
import { PAIR_AAD, type PairEnvelope } from '../../src/crypto/pairCrypto';
import type { PairingPayload } from '../../src/crypto/pairingPayload';

const mockAskConfirmationCode = jest.fn();
mock.module('../../src/commands/pairConfirmationCode', () => ({
  askConfirmationCode: mockAskConfirmationCode,
}));

const mockAuthorizeDevice = jest.fn();
const mockPollDeviceToken = jest.fn();
mock.module('../../src/auth/deviceGrant', () => ({
  authorizeDevice: mockAuthorizeDevice,
  pollDeviceToken: mockPollDeviceToken,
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
const mockCoDecryptTransport = jest.fn();
const mockWrapInstalledCustody = jest.fn();
mock.module('../../src/service/serviceClient', () => ({
  ServiceClient: jest.fn().mockImplementation(() => ({
    setTokenProvider: mockSetTokenProvider,
    pickupDevicePairing: mockPickupDevicePairing,
    coDecrypt: mockCoDecryptTransport,
    wrapOuterLayer: mockWrapInstalledCustody,
  })),
}));

const realGlobalConfig = await import('../../src/config/globalConfig');
const mockReadLocalRoot = jest.fn();
const mockSaveLocalRoot = jest.fn();
const mockWriteOrgKeyFileRaw = jest.fn();
const mockHasUsableOrgKeys = jest.fn();
const mockSaveSourceTransport = jest.fn();
const mockClearSourceTransport = jest.fn();
mock.module('../../src/config/globalConfig', () => ({
  ...realGlobalConfig,
  hasUsableOrgKeys: mockHasUsableOrgKeys,
  readLocalRoot: mockReadLocalRoot,
  saveLocalRoot: mockSaveLocalRoot,
  writeOrgKeyFileRaw: mockWriteOrgKeyFileRaw,
  saveSourceTransport: mockSaveSourceTransport,
  clearSourceTransport: mockClearSourceTransport,
}));

// Masked-link work (CAP-684 follow-up): `renderTerminalQr` is mocked so
// tests can assert on exactly what url it was called with (the QR must
// always encode the FULL url — with the real `?code=...` — never the
// masked text, Vince's explicit addendum) without depending on a real TTY.
const mockRenderTerminalQr = jest.fn();
mock.module('../../src/ui/terminalQr', () => ({ renderTerminalQr: mockRenderTerminalQr }));

import { pairCommand } from '../../src/commands/pairCommand';

/**
 * Seals `payload` to `recipientPublicKeyRaw` the way Keep's browser JS does
 * — mirrors tests/crypto/pairCrypto.test.ts's helper — and returns it
 * JSON-stringified, matching the real wire contract: `POST
 * /device-pairings/pickup`'s `sealed` field is a JSON STRING (the
 * `JSON.stringify` of the `{v:1,epk,iv,ct}` envelope), never an
 * already-parsed object. Every test that calls this therefore exercises
 * `pairCommand`'s `JSON.parse` + validate step for real, not a mock of it.
 */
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
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(payload));
  const ctBuf = Buffer.from(await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: PAIR_AAD, tagLength: 128 },
    aesKey,
    plaintextBytes,
  ));
  const envelope: PairEnvelope = { v: 1, epk: epkRaw.toString('base64url'), iv: Buffer.from(iv).toString('base64url'), ct: ctBuf.toString('base64url') };
  return JSON.stringify(envelope);
}

/** The public key `pairCommand` sent to `authorizeDevice` on its (only) call this test — read from the mock's own call log, never a variable this file reassigns. */
function capturedPairPublicKey(): Buffer {
  const [, publicKey] = mockAuthorizeDevice.mock.calls[0] as [string, string];
  return Buffer.from(publicKey, 'base64url');
}

/**
 * Reads back what `console.log`/`console.error` were called with straight
 * from the spy's own call log — no accumulator of our own to mutate on
 * every call. `mockRestore()` clears `.mock.calls`, so callers must read
 * `stdout()`/`stderr()` BEFORE calling `restore()`.
 */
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

/** Runs `run`, capturing stdout/stderr around it — read before the spies are restored, every time. */
async function withCapturedIo(run: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const io = captureStdio();
  try {
    await run();
    return { stdout: io.stdout(), stderr: io.stderr() };
  } finally {
    io.restore();
  }
}

const EXCHANGE_USER = { id: 'user-456', email: 'mike@example.com', first_name: null, last_name: null };

function buildPayload(overrides?: Partial<PairingPayload>): PairingPayload {
  return {
    v: 1,
    entries: [{
      org_id: 'org-123',
      user_id: 'user-456',
      k_local: Buffer.alloc(32, 5).toString('base64url'),
      key_enc: JSON.stringify({ version: '2.0', org_id: 'org-123', encrypted_master_key: 'blob', wrapping_method: 'local_root', created_at: '2026-09-29T00:00:00.000Z' }),
    }],
    ...overrides,
  };
}

describe('pairCommand', () => {
  const mockExit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as any);

  beforeEach(() => {
    jest.clearAllMocks();

    mockAuthorizeDevice.mockResolvedValue({ device_code: 'device-1', user_code: 'ABCD-EFGH', verification_uri: 'https://x/verify', expires_in: 600, interval: 5 });
    mockPollDeviceToken.mockResolvedValue({
      token: { access_token: 'jwt', refresh_token: 'rt', expires_in: 600 },
      user: EXCHANGE_USER,
      organizations: [{ id: 'org-123', workos_org_id: 'wo_1', name: 'Acme' }],
      pairedOrgId: 'org-123',
    });
    mockInstallDeviceGrantSession.mockResolvedValue({ success: true, organization_id: 'org-123', user_id: EXCHANGE_USER.id });
    mockAuthenticateSilent.mockResolvedValue({ success: true, organization_id: 'org-123', user_id: EXCHANGE_USER.id });
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser(buildPayload(), capturedPairPublicKey()) }));
    mockReadLocalRoot.mockReturnValue(null);
    mockRenderTerminalQr.mockReturnValue(null);
    mockHasUsableOrgKeys.mockReturnValue(false);
  });

  describe('sign-in only (capy pair): the org Keep bound decides', () => {
    test('asks Keep /pair, sends --org only as a hint, and never sends a project', async () => {
      mockHasUsableOrgKeys.mockReturnValue(true);
      await withCapturedIo(() => pairCommand({ org: 'org-hint' }));
      const [, , scope] = mockAuthorizeDevice.mock.calls[0] as [string, string, Record<string, unknown>];
      expect(scope).toMatchObject({ mode: 'session', orgId: 'org-hint', projectId: null, signup: false });
      const [qrArg] = mockRenderTerminalQr.mock.calls[0] as [string];
      expect(qrArg).toBe('https://keep.capy.sc/pair?code=ABCD-EFGH');
    });

    test('keys here for the bound org: the session is installed and nothing is picked up', async () => {
      mockHasUsableOrgKeys.mockImplementation((orgId: string, userId: string) => orgId === 'org-123' && userId === 'user-456');
      const { stdout } = await withCapturedIo(() => pairCommand({ json: true }));
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, keys: 'already_present' });
      expect(mockInstallDeviceGrantSession).toHaveBeenCalledTimes(1);
      expect(mockPickupDevicePairing).not.toHaveBeenCalled();
    });

    test('keys here only for the hinted org, not the bound one: PAIR_TRANSPORT_REQUIRED, nothing installed', async () => {
      mockHasUsableOrgKeys.mockImplementation((orgId: string) => orgId === 'org-hint');
      await expect(withCapturedIo(() => pairCommand({ json: true, org: 'org-hint' }))).rejects.toThrow('process.exit:1');
      expect(mockInstallDeviceGrantSession).not.toHaveBeenCalled();
      expect(mockPickupDevicePairing).not.toHaveBeenCalled();
    });

    test('a service that reports no bound org: refused, nothing installed', async () => {
      mockHasUsableOrgKeys.mockReturnValue(true);
      mockPollDeviceToken.mockResolvedValueOnce({
        token: { access_token: 'jwt', refresh_token: 'rt', expires_in: 600 },
        user: EXCHANGE_USER,
        organizations: [],
        pairedOrgId: null,
      });
      await expect(withCapturedIo(() => pairCommand({ json: true }))).rejects.toThrow('process.exit:1');
      expect(mockInstallDeviceGrantSession).not.toHaveBeenCalled();
    });
  });

  test('the selected current Transport scopes to its organization before unwrapping, even when the grant default differs', async () => {
    const org = 'org-selected';
    const root = Buffer.alloc(32, 5);
    const transportId = '11111111-1111-4111-8111-111111111111';
    const inner = encryptMasterKey(Buffer.alloc(32, 8), deriveLocalInnerKey(root), masterKeyAAD(EXCHANGE_USER.id, org));
    const keyFile = { version: '2.0', org_id: org, encrypted_master_key: 'synthetic-transport-outer', wrapping_method: 'local_root', transport_id: transportId };
    const payload: PairingPayload = { v: 1, entries: [{ org_id: org, user_id: EXCHANGE_USER.id, k_local: root.toString('base64url'), key_enc: JSON.stringify(keyFile) }] };
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser(payload, capturedPairPublicKey()) }));
    mockPollDeviceToken.mockResolvedValueOnce({ token: { access_token: 'jwt', refresh_token: 'rt', expires_in: 600 }, user: EXCHANGE_USER,
      organizations: [{ id: org, workos_org_id: 'wo_2', name: 'Selected' }], pairedOrgId: org });
    mockAuthenticateSilent.mockResolvedValue({ success: true, organization_id: org, user_id: EXCHANGE_USER.id });
    mockCoDecryptTransport.mockResolvedValue({ plaintext: inner });
    mockWrapInstalledCustody.mockResolvedValue({ ciphertext: 'synthetic-installation-outer' });
    await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    expect(mockAuthenticateSilent).toHaveBeenCalledWith(org);
    expect(mockCoDecryptTransport).toHaveBeenCalledWith(org, keyFile.encrypted_master_key, undefined, transportId);
    expect(mockWrapInstalledCustody).toHaveBeenCalledWith(org, inner);
    expect(mockWriteOrgKeyFileRaw).toHaveBeenCalledWith(org, expect.any(String), EXCHANGE_USER.id);
    // key.enc no longer names the Transport; which one the keys came from is kept beside them (CAP-921).
    expect(mockSaveSourceTransport).toHaveBeenCalledWith(org, EXCHANGE_USER.id, transportId);
  });

  test('a scope change to another account or organization refuses Transport access and every key write', async () => {
    const entry = buildPayload().entries[0];
    const keyFile = { ...JSON.parse(entry.key_enc), transport_id: '11111111-1111-4111-8111-111111111111' };
    const payload = buildPayload({ entries: [{ ...entry, key_enc: JSON.stringify(keyFile) }] });
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser(payload, capturedPairPublicKey()) }));
    for (const identity of [{ success: true, user_id: 'user-other', organization_id: 'org-123' },
      { success: true, user_id: EXCHANGE_USER.id, organization_id: 'org-other' }]) {
      mockAuthorizeDevice.mockClear();
      mockAuthenticateSilent.mockResolvedValue(identity);
      const { stdout } = await withCapturedIo(async () => {
        await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
      });
      expect(stdout).toContain('The selected Transport account or organization could not be verified.');
    }
    expect(mockCoDecryptTransport).not.toHaveBeenCalled();
    expect(mockWrapInstalledCustody).not.toHaveBeenCalled();
    expect(mockSaveLocalRoot).not.toHaveBeenCalled();
    expect(mockWriteOrgKeyFileRaw).not.toHaveBeenCalled();
  });

  test('writes local.key + key.enc for every entry matching the logged-in user, and reports it under --json', async () => {
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    expect(stdout.trim().startsWith('{')).toBe(true);
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.paired).toEqual([{ org_id: 'org-123', user_id: 'user-456' }]);

    expect(mockSaveLocalRoot).toHaveBeenCalledTimes(1);
    const [orgArg, kLocalArg, userArg] = mockSaveLocalRoot.mock.calls[0];
    expect(orgArg).toBe('org-123');
    expect(userArg).toBe('user-456');
    expect(Buffer.isBuffer(kLocalArg)).toBe(true);
    expect(kLocalArg.equals(Buffer.alloc(32, 5))).toBe(true);

    expect(mockWriteOrgKeyFileRaw).toHaveBeenCalledTimes(1);
    expect(mockWriteOrgKeyFileRaw.mock.calls[0][0]).toBe('org-123');
    expect(mockWriteOrgKeyFileRaw.mock.calls[0][2]).toBe('user-456');
  });

  test('the terminal flow no longer emits any presentation event: under --json stdout is the one result and stderr stays empty', async () => {
    const { stdout, stderr } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    expect(JSON.parse(stdout).ok).toBe(true);
    expect(stderr).toBe('');
  });

  // CAP-684 follow-up: `bun test`'s stdin is never a real TTY, so this
  // exercises the non-interactive human path (masked link + a `--json`
  // hint) — the TTY/interactive OSC 8 + key-prompt path (and the
  // concurrent-with-polling property) is exercised at the mechanism level
  // in tests/ui/maskedLinkPrompt.test.ts, since driving a REAL raw-mode
  // stdin through a faked `isTTY` throws (not a real TTY-backed stream) —
  // the same constraint documented in
  // tests/commands/deployDokploySystemStoreToken.test.ts.
  test('human mode (non-TTY) prints the code and the MASKED link, plus a --json hint — never the query string', async () => {
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true }));
    expect(stdout).toContain('ABCD-EFGH');
    expect(stdout).toContain('https://keep.capy.sc/transport/pair?…');
    expect(stdout).toMatch(/Key fingerprint: [0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}/);
    expect(stdout).toContain('Run with --json to print the full link.');
    // The device code as a query param (the sensitive redeemable value)
    // must never appear in plain text.
    expect(stdout).not.toContain('code=ABCD-EFGH');
  });

  test('the QR always encodes the FULL device link (?code=... and all), never the masked text', async () => {
    await withCapturedIo(() => pairCommand({ transport: true }));
    expect(mockRenderTerminalQr).toHaveBeenCalledTimes(1);
    const [qrArg] = mockRenderTerminalQr.mock.calls[0] as [string];
    expect(qrArg).toBe('https://keep.capy.sc/transport/pair?code=ABCD-EFGH');
    expect(qrArg).not.toBe('https://keep.capy.sc/transport/pair?…');
  });

  test('only writes entries whose user_id matches the logged-in user', async () => {
    mockPickupDevicePairing.mockImplementation(async () => ({
      sealed: await sealAsBrowser(
        buildPayload({
          entries: [
            { org_id: 'org-123', user_id: 'user-456', k_local: Buffer.alloc(32, 1).toString('base64url'), key_enc: '{}' },
            { org_id: 'org-123', user_id: 'someone-else', k_local: Buffer.alloc(32, 2).toString('base64url'), key_enc: '{}' },
          ],
        }),
        capturedPairPublicKey(),
      ),
    }));
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    const parsed = JSON.parse(stdout);
    expect(parsed.paired).toEqual([{ org_id: 'org-123', user_id: 'user-456' }]);
    expect(mockSaveLocalRoot).toHaveBeenCalledTimes(1);
    expect(mockSaveLocalRoot.mock.calls[0][0]).toBe('org-123');
  });

  test('only writes keys for the org Keep bound the pairing to (paired_org_id); any other org in the envelope is ignored', async () => {
    mockPickupDevicePairing.mockImplementation(async () => ({
      sealed: await sealAsBrowser(
        buildPayload({
          entries: [
            { org_id: 'org-123', user_id: 'user-456', k_local: Buffer.alloc(32, 1).toString('base64url'), key_enc: '{}' },
            { org_id: 'org-elsewhere', user_id: 'user-456', k_local: Buffer.alloc(32, 2).toString('base64url'), key_enc: '{}' },
          ],
        }),
        capturedPairPublicKey(),
      ),
    }));
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    expect(JSON.parse(stdout).paired).toEqual([{ org_id: 'org-123', user_id: 'user-456' }]);
    expect(mockSaveLocalRoot).toHaveBeenCalledTimes(1);
  });

  test('CAP-983: the sealed handoff secret is kept in memory for this run once the keys are installed, never printed', async () => {
    const { forgetHandoff, takeHandoff } = await import('../../src/conversation/handoff');
    forgetHandoff();
    const handoff = Buffer.alloc(32, 9).toString('base64url');
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser({ ...buildPayload(), handoff } as PairingPayload, capturedPairPublicKey()) }));
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    expect(JSON.parse(stdout).ok).toBe(true);
    expect(stdout).not.toContain(handoff);
    expect(takeHandoff('org-other', 'user-456')).toBeNull();
    expect(takeHandoff('org-123', 'user-456')?.toString('base64url')).toBe(handoff);
    // Taken once.
    expect(takeHandoff('org-123', 'user-456')).toBeNull();
  });

  test('CAP-983: no handoff secret is kept when the keys are not installed', async () => {
    const { forgetHandoff, takeHandoff } = await import('../../src/conversation/handoff');
    forgetHandoff();
    const handoff = Buffer.alloc(32, 9).toString('base64url');
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser({ ...buildPayload({ entries: [] }), handoff } as PairingPayload, capturedPairPublicKey()) }));
    await withCapturedIo(async () => { await expect(pairCommand({ transport: true, json: true })).rejects.toThrow(); });
    expect(takeHandoff('org-123', 'user-456')).toBeNull();
  });

  test('refuses with coded PAIR_NO_KEYS when no entry matches the logged-in user', async () => {
    mockPickupDevicePairing.mockImplementation(async () => ({
      sealed: await sealAsBrowser(buildPayload({ entries: [] }), capturedPairPublicKey()),
    }));
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
    });
    // Only the final refusal is on stdout, and it must be pure JSON.
    const parsed = JSON.parse(stdout);
    expect(parsed.code).toBe('PAIR_NO_KEYS');
    expect(mockSaveLocalRoot).not.toHaveBeenCalled();
  });

  test('refuses with coded PAIR_LOCAL_KEY_CONFLICT when local.key already exists with a different value, and does not write', async () => {
    mockReadLocalRoot.mockReturnValue(Buffer.alloc(32, 9)); // different from the sealed entry's k_local (all 5s)
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.code).toBe('PAIR_LOCAL_KEY_CONFLICT');
    expect(mockSaveLocalRoot).not.toHaveBeenCalled();
  });

  test('--force overwrites a conflicting local.key', async () => {
    mockReadLocalRoot.mockReturnValue(Buffer.alloc(32, 9));
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true, force: true }));
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(mockSaveLocalRoot).toHaveBeenCalledTimes(1);
  });

  test('an identical existing local.key is not a conflict, --force or not', async () => {
    mockReadLocalRoot.mockReturnValue(Buffer.alloc(32, 5)); // matches the sealed entry's k_local
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(mockSaveLocalRoot).toHaveBeenCalledTimes(1);
  });

  test('device pairing denial refuses with a coded CapyError, never a bare exit', async () => {
    mockPollDeviceToken.mockRejectedValue(new CapyError('Device pairing was denied', ERROR_CODES.AUTH_FAILED, { reason: 'access_denied' }));
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.code).toBe('AUTH_FAILED');
    expect(mockPickupDevicePairing).not.toHaveBeenCalled();
  });

  test('falls back to authenticateSilent() when the device-grant token has no scoped org yet', async () => {
    mockInstallDeviceGrantSession.mockResolvedValue({ success: true, organization_id: '', user_id: EXCHANGE_USER.id });
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    expect(mockAuthenticateSilent).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
  });

  test('a pickup refusal (e.g. PAIRING_NOT_READY) surfaces its own code, not a generic one', async () => {
    mockPickupDevicePairing.mockRejectedValue(new CapyError('Not sealed yet', ERROR_CODES.PAIRING_NOT_READY));
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.code).toBe('PAIRING_NOT_READY');
  });

  test('pickup\'s `sealed` field is a JSON string end to end — parsed and opened, never handled as a pre-parsed object', async () => {
    // The default `beforeEach` mock already builds `sealed` via
    // `sealAsBrowser`, matching the real wire contract (a JSON string, not
    // an object). Run the whole command, confirm it succeeds (proving
    // `pairCommand` actually parsed and opened that string), then inspect
    // what the mock handed back to prove it really was a string and not an
    // object a future regression quietly reverted to.
    const { stdout } = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);

    expect(mockPickupDevicePairing).toHaveBeenCalledTimes(1);
    const result = await mockPickupDevicePairing.mock.results[0].value;
    expect(typeof result.sealed).toBe('string');
    const parsedEnvelope = JSON.parse(result.sealed);
    expect(parsedEnvelope).toMatchObject({ v: 1 });
    expect(typeof parsedEnvelope.epk).toBe('string');
    expect(typeof parsedEnvelope.iv).toBe('string');
    expect(typeof parsedEnvelope.ct).toBe('string');
  });

  test('a malformed `sealed` string refuses with a coded INVALID_FORMAT, not a crash', async () => {
    mockPickupDevicePairing.mockResolvedValue({ sealed: 'not json at all' });
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.code).toBe('INVALID_FORMAT');
    expect(mockSaveLocalRoot).not.toHaveBeenCalled();
  });

  test('a `sealed` string that parses but has the wrong shape also refuses with INVALID_FORMAT', async () => {
    mockPickupDevicePairing.mockResolvedValue({ sealed: JSON.stringify({ v: 1, epk: 'x' }) }); // missing iv/ct
    const { stdout } = await withCapturedIo(async () => {
      await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.code).toBe('INVALID_FORMAT');
  });
  test('installs current staging Transport custody only after real envelope and inner AEAD verification', async () => {
    const root = Buffer.alloc(32, 6);
    const transportId = '11111111-1111-4111-8111-111111111111';
    const inner = encryptMasterKey(Buffer.alloc(32, 8), deriveLocalInnerKey(root), masterKeyAAD(EXCHANGE_USER.id, 'org-123'));
    const keyFile = { version: '2.0', org_id: 'org-123', encrypted_master_key: 'transport-outer', wrapping_method: 'local_root', transport_id: transportId };
    const payload: PairingPayload = { v: 1, entries: [{ org_id: 'org-123', user_id: EXCHANGE_USER.id, k_local: root.toString('base64url'), key_enc: JSON.stringify(keyFile) }] };
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser(payload, capturedPairPublicKey()) }));
    mockCoDecryptTransport.mockResolvedValue({ plaintext: inner });
    mockWrapInstalledCustody.mockResolvedValue({ ciphertext: 'installation-outer' });
    const io = await withCapturedIo(() => pairCommand({ transport: true, json: true }));
    expect(JSON.parse(io.stdout).ok).toBe(true);
    expect(mockCoDecryptTransport).toHaveBeenCalledWith('org-123', 'transport-outer', undefined, transportId);
    expect(mockWrapInstalledCustody).toHaveBeenCalledWith('org-123', inner);
    expect(mockSaveLocalRoot).toHaveBeenCalledWith('org-123', root, EXCHANGE_USER.id);
    const written = JSON.parse(mockWriteOrgKeyFileRaw.mock.calls[0][1]);
    expect(written.encrypted_master_key).toBe('installation-outer');
    expect(written).not.toHaveProperty('transport_id');
  });

  test('a current Transport with the wrong inner key cannot write any key file', async () => {
    const payload: PairingPayload = { v: 1, entries: [{ org_id: 'org-123', user_id: EXCHANGE_USER.id, k_local: Buffer.alloc(32, 6).toString('base64url'),
      key_enc: JSON.stringify({ version: '2.0', org_id: 'org-123', encrypted_master_key: 'transport-outer', wrapping_method: 'local_root', transport_id: '11111111-1111-4111-8111-111111111111' }) }] };
    mockPickupDevicePairing.mockImplementation(async () => ({ sealed: await sealAsBrowser(payload, capturedPairPublicKey()) }));
    mockCoDecryptTransport.mockResolvedValue({ plaintext: encryptMasterKey(Buffer.alloc(32, 8), deriveLocalInnerKey(Buffer.alloc(32, 1)), masterKeyAAD(EXCHANGE_USER.id, 'org-123')) });
    const io = await withCapturedIo(async () => {
      await expect(pairCommand({ transport: true, json: true })).rejects.toThrow();
    });
    expect(JSON.parse(io.stdout).code).toBe('DECRYPT_KEY_MISMATCH');
    expect(mockWrapInstalledCustody).not.toHaveBeenCalled();
    expect(mockSaveLocalRoot).not.toHaveBeenCalled();
    expect(mockWriteOrgKeyFileRaw).not.toHaveBeenCalled();
  });

});
