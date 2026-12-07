/**
 * `capy pair` (CAP-684, docs/basic-pair.md) — brings this machine into an
 * org by pulling `local.key` + `key.enc` from a browser already signed into
 * Keep, via a WorkOS RFC 8628 device-grant login.
 *
 * 1. Mint a one-time P-384 + ML-KEM-1024 key pair and `POST /auth/device/authorize`.
 * 2. Print a QR code + link, then poll `/auth/device/token` (RFC 8628).
 * 3. Once approved, require confirmation of the returned account before
 *    installing the session the same way `capy` login does
 *    (`AuthService#installDeviceGrantSession`).
 * 4. `POST /device-pairings/pickup` with the new token, open the sealed
 *    payload with the key pair from step 1, and write `local.key` +
 *    `key.enc` for every entry whose `user_id` matches the logged-in user.
 *
 * Signing in WITHOUT moving keys is not this command: that is `capy --remote`
 * (`remoteSignInCommand.ts`), which shares the link screen, the polling and the
 * account confirmation below.
 */
import { confirmPairAccount } from './pairAccountConfirmation';
import { resolveActiveUrl } from '../config/profileConfig';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { generatePairKeyPair, openPairEnvelope, parsePairEnvelope } from '../crypto/pairCrypto';
import { authorizeDevice, pollDeviceToken, DeviceGrantFlow, type DeviceAuthorizeResult, type DeviceTokenExchange } from '../auth/deviceGrant';
import { AuthService } from '../auth/authService';
import { ServiceClient } from '../service/serviceClient';
import { readLocalRoot, saveLocalRoot, writeOrgKeyFileRaw } from '../config/globalConfig';
import { renderTerminalQr, type RenderedTerminalQr } from '../ui/terminalQr';
import { printMaskedLinkBlock, maskLink, type MaskedLinkPromptHandle } from '../ui/maskedLinkPrompt';
import { isFullScreenQrEligible, startFullScreenQrView, printMaskedLinkFooter } from '../ui/fullScreenQr';
import { CapyError, ERROR_CODES } from '../types/index';
import { refuseError } from './pairingRefusal';
import type { PairingEntry } from '../crypto/pairingPayload';
import { createPairingHandoff, removePairingHandoff } from '../ui/pairingPresentation';

export interface PairOptions {
  readonly json?: boolean;
  readonly force?: boolean;
  readonly apiUrl?: string;
  readonly devMode?: boolean;
}

interface PairedOrg {
  readonly org_id: string;
  readonly user_id: string;
}

/** Writes one entry's `local.key` + `key.enc`, honoring the local.key conflict guard. Returns whether it was written or skipped (--force not needed, values matched). */
function writeEntry(entry: PairingEntry, force: boolean): 'written' {
  const newKLocal = Buffer.from(entry.k_local, 'base64url');
  const existing = readLocalRoot(entry.org_id, entry.user_id);
  if (existing && !existing.equals(newKLocal) && !force) {
    throw new CapyError(
      `This machine already has a different local key for org ${entry.org_id} — pass --force to overwrite it.`, // COPY-FLAG
      ERROR_CODES.PAIR_LOCAL_KEY_CONFLICT,
      { org_id: entry.org_id },
    );
  }
  saveLocalRoot(entry.org_id, newKLocal, entry.user_id);
  writeOrgKeyFileRaw(entry.org_id, entry.key_enc, entry.user_id);
  return 'written';
}

const PAIR_LINK_LABEL = 'Approve on your other device:'; // COPY-FLAG


/**
 * Prints the non-`--json` (human) link block: QR (always the full,
 * unmasked `deviceLink` — a phone scanning it needs the real `code` query
 * param) then the masked link, interactive on a real TTY. `--json`'s own
 * structured presentation event (on stderr) is a separate branch in
 * `pairCommand` below — this function is never called under `--json`.
 *
 * Full-screen centered QR (CAP-692 follow-up, shared with `capy transport`
 * via `fullScreenQr.ts`) only in a real interactive TTY, never under
 * `NO_COLOR`. The returned handle's `done`/`stop()` behave identically
 * either way, so the caller (`pairCommand` below) runs the device-token
 * poll concurrently with either variant the exact same way, and calls
 * `stop()` once the poll settles whether or not the user ever pressed a
 * key — same contract `startMaskedLinkPrompt` has always had.
 */
function printHumanPairBlock(deviceLink: string, qr: RenderedTerminalQr | null, userCode: string, label: string): MaskedLinkPromptHandle | null {
  const masked = maskLink(deviceLink, 'query');

  if (isFullScreenQrEligible(false) && qr) {
    const view = startFullScreenQrView({
      fullUrl: deviceLink,
      maskedUrl: masked,
      label,
      qr,
      linkDetailLines: [`Code: ${userCode}`], // COPY-FLAG (same text as the non-full-screen path below)
    });
    // Whenever the view closes — the user pressed q, or the surrounding
    // poll's `finally { prompt?.stop() }` closed it for them — the masked
    // link + code need to be left in scrollback, same as the non-full-screen
    // path already leaves in place from its very first print.
    void view.done.then(() => {
      printMaskedLinkFooter(process.stdout, {
        fullUrl: deviceLink,
        maskedUrl: masked,
        label,
        extraLines: [`Code: ${userCode}`], // COPY-FLAG (same text as the non-full-screen path below)
      });
    });
    return view;
  }

  // The link goes first: on a phone the QR code fills the screen and a link under it scrolls out of view.
  console.log('');
  const prompt = printMaskedLinkBlock({ fullUrl: deviceLink, kind: 'query', label });
  console.log(`  Code: ${userCode}`); // COPY-FLAG
  console.log('');
  if (qr) {
    console.log(qr.text);
    if (qr.hint) console.log(qr.hint);
    console.log('');
  }
  return prompt;
}

export interface DeviceApproval {
  readonly apiUrl: string;
  readonly authorize: DeviceAuthorizeResult;
  /** The link shown to the human and encoded in the QR. */
  readonly deviceLink: string;
  /** The line shown in front of the link on a terminal. */
  readonly linkLabel: string;
  readonly requestedAtMs: number;
  readonly flow: DeviceGrantFlow;
  readonly json: boolean;
}

/**
 * Shows the approval link (QR + masked link on a terminal, or the structured handoff under `--json`) and polls the
 * flow's token endpoint until the human approves. Shared by `capy pair` and `capy --remote`.
 *
 * The QR always encodes the FULL deviceLink (fragment/query and all) — only the TEXT link is ever masked.
 *
 * The poll and the masked-link key listener (`c`/`r`/`q`) run CONCURRENTLY — the listener is event-driven (stdin
 * 'data'), never a blocking read, so it can never delay this. `prompt.stop()` always runs once the poll settles
 * (success OR failure), restoring raw mode and detaching the listener even if the user never pressed a key.
 */
export async function presentAndAwaitApproval(approval: DeviceApproval): Promise<DeviceTokenExchange> {
  const { apiUrl, authorize, deviceLink, linkLabel, requestedAtMs, flow, json } = approval;
  const qr = json ? null : renderTerminalQr(deviceLink);

  // JSON callers receive a self-contained handoff before polling begins.
  const prompt = json ? null : printHumanPairBlock(deviceLink, qr, authorize.user_code, linkLabel);
  const handoff = json ? await createPairingHandoff({
    approvalUrl: deviceLink,
    userCode: authorize.user_code,
    expiresInSeconds: authorize.expires_in,
    requestedAtMs,
  }) : null;
  if (handoff) console.error(JSON.stringify(handoff));

  try {
    return await pollDeviceToken(apiUrl, authorize.device_code, {
      intervalMs: authorize.interval * 1000,
      timeoutMs: authorize.expires_in * 1000,
      flow,
    });
  } finally {
    prompt?.stop();
    if (handoff) await removePairingHandoff(handoff);
  }
}

/**
 * Requires confirmation of the returned account, then installs the session the same way `capy` login does. Declining
 * installs nothing. Returns the `AuthService` that holds the new session.
 */
export async function confirmAndInstallSession(exchange: DeviceTokenExchange, options: PairOptions): Promise<AuthService> {
  if (!await confirmPairAccount(exchange.user.email, options.json === true)) {
    throw new CapyError(
      'Pairing cancelled. No session or keys were installed.',
      ERROR_CODES.AUTH_FAILED,
    );
  }

  const authService = new AuthService(options.apiUrl, options.devMode === true);
  const installed = await authService.installDeviceGrantSession(exchange.token, exchange.user, exchange.organizations);
  if (!installed.organization_id) {
    // Multi-org account with no org scoped by the device-grant token yet —
    // resolve into one the same way every other org-context command does.
    await authService.authenticateSilent();
  }
  return authService;
}

/** Authorize with a one-time key pair, approve in Keep, confirm, install, pick up the sealed keys. */
async function pairWithKeys(apiUrl: string, options: PairOptions): Promise<void> {
  const json = options.json === true;
  const force = options.force === true;

  const keyPair = generatePairKeyPair();
  const requestedAtMs = Date.now();
  const authorize = await authorizeDevice(apiUrl, keyPair.publicKey);

  const exchange = await presentAndAwaitApproval({
    apiUrl,
    authorize,
    deviceLink: `${resolveKeepOrigin()}/device?code=${encodeURIComponent(authorize.user_code)}`,
    linkLabel: PAIR_LINK_LABEL,
    requestedAtMs,
    flow: DeviceGrantFlow.Keys,
    json,
  });
  const authService = await confirmAndInstallSession(exchange, options);

  const serviceClient = new ServiceClient(options.apiUrl, options.devMode === true);
  serviceClient.setTokenProvider((rejected) => authService.getValidToken(rejected));

  const { sealed } = await serviceClient.pickupDevicePairing(authorize.device_code);
  const envelope = parsePairEnvelope(sealed);
  const payload = openPairEnvelope(envelope, keyPair);

  const matching = payload.entries.filter((e) => e.user_id === exchange.user.id);
  if (matching.length === 0) {
    throw new CapyError(
      'No keys were waiting for this account — run `capy transport` on a machine that already has them, then try again.', // COPY-FLAG
      ERROR_CODES.PAIR_NO_KEYS,
    );
  }

  const paired: readonly PairedOrg[] = matching.map((entry) => {
    writeEntry(entry, force);
    return { org_id: entry.org_id, user_id: entry.user_id };
  });

  if (json) {
    console.log(JSON.stringify({ ok: true, user_id: exchange.user.id, paired }, null, 2));
    return;
  }

  console.log('');
  console.log(`  Paired ${paired.length} organization${paired.length === 1 ? '' : 's'} to this machine.`); // COPY-FLAG
  console.log('');
}

export async function pairCommand(options: PairOptions = {}): Promise<void> {
  const json = options.json === true;
  try {
    // Same precedence ServiceClient's constructor uses: explicit override
    // wins, otherwise the profile chain (CAPY_API_URL → profile → default).
    const apiUrl = options.apiUrl || resolveActiveUrl(options.devMode === true);

    await pairWithKeys(apiUrl, options);
  } catch (err) {
    refuseError(err, json);
  }
}
