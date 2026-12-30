import inquirer from 'inquirer';
import type { TargetSetup } from '../adapter';
import { LIST_THEME } from '../../ui/promptStyle';
import {
  baseUrlProblem,
  resolveDokployApiKey,
  parseDokployServiceUrl,
  looksLikeUrl,
  verifyDokployService,
  resolveDokployEnvironmentLabel,
} from './dokploy';
import type { ResolveDokployApiKeyResult, DokployServiceKind, DokployServiceUrlOk } from './dokploy';
import {
  DOKPLOY_CONNECTOR_SECRET_NAME,
  DOKPLOY_TARGET_SECRET_NAME,
  DokploySystemStoreCallOptions,
  createDokployClient,
} from '../dokployApi';
import { ERROR_CODES } from '../../types/index';

const DIM = (s: string) => `\x1b[90m${s}\x1b[0m`;
const RED = (s: string) => `\x1b[31m${s}\x1b[0m`;

/**
 * Resolve the Dokploy API key for the SETUP PICKER's own verification call
 * (CAP-657 URL input follow-up) — deliberately separate from
 * `resolveDokployApiKeyOnce` (which needs a saved `TargetConfig` that
 * doesn't exist yet while the picker is still building one). Same store,
 * same "target key first, connector key as a fallback" wiring
 * (`getDirectionalConnectorSecret`) — just callable with only a `tokenEnv`
 * and an org id.
 *
 * `interactive: false` ALWAYS — a validator review flagged the original
 * `true` here as a `--dry-run` prompt leak: `capy deploy --dry-run` with no
 * saved targets yet still reaches this picker (that fallthrough predates
 * CAP-657 and isn't touched here), and "a human is right there, it's a
 * terminal prompt" is true regardless of `--dry-run` — dry-run must change
 * NOTHING, and letting this verification's own key lookup interactively
 * PREREQ-PROMPT-AND-SAVE a brand-new org system-store secret is a real
 * side effect, not a preview. `interactive: false` makes this a pure READ:
 * an already-saved key is used silently; a missing one falls through to
 * "could not verify, saving as entered" (`resolveDokployServiceOptions`)
 * with no prompt and no write, exactly like every other verification
 * failure mode. The real deploy-time key resolution
 * (`resolveDokployApiKeyOnce`, used by `preflight`/`deploy`) is unaffected
 * and still prompts-and-saves when genuinely interactive.
 */
async function resolveDokployApiKeyForPicker(
  tokenEnv: string | undefined,
  orgId: string | undefined,
  address: Readonly<{ value: string; approved: boolean }>,
): Promise<ResolveDokployApiKeyResult> {
  const { getDirectionalConnectorSecret } = await import('../../system/systemStore');
  const getConnectorSecret = (name: string, opts: DokploySystemStoreCallOptions) =>
    getDirectionalConnectorSecret(name, DOKPLOY_CONNECTOR_SECRET_NAME, {
      ...opts,
      missingWithFallbackCode: ERROR_CODES.DOKPLOY_TARGET_KEY_MISSING,
    });
  return resolveDokployApiKey({
    tokenEnv,
    env: process.env,
    interactive: false,
    orgId,
    address,
    storeName: DOKPLOY_TARGET_SECRET_NAME,
    deps: { getConnectorSecret },
  });
}

/**
 * The org system variable for the Dokploy URL, read through the shared resolver (CAP-703); `undefined` when it is
 * unset, cannot be read (not an admin) or there is no org. Never prompts.
 */
async function storedDokployBaseUrl(orgId: string | undefined): Promise<string | undefined> {
  if (orgId === undefined) return undefined;
  try {
    const { resolveDokployBaseUrl, realBaseUrlStoreOpener } = await import('../dokployBaseUrl');
    const resolved = await resolveDokployBaseUrl({
      dryRun: true,
      openStore: realBaseUrlStoreOpener(orgId, false),
      savedTargetUrl: () => undefined,
    });
    return resolved.ok ? resolved.baseUrl : undefined;
  } catch {
    return undefined;
  }
}

/** `new URL(raw).host`, or `undefined` for anything that doesn't parse — never throws. */
function hostOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw).host;
  } catch {
    return undefined;
  }
}

/** Whether a setup-picker answer reads as a bare Dokploy id rather than a URL. */
function isBareDokployId(answer: string): boolean {
  return !looksLikeUrl(answer);
}

/**
 * The legacy three-question shape (kind, then base URL — the id is already
 * known, either typed just now as a bare id or carried over from an existing
 * target): still reachable when the picker's one URL question gets a bare
 * id instead of a link, or when re-editing a target whose URL can't be
 * reconstructed (see `resolveDokployServiceOptions`'s doc for why).
 */
async function askDokployKindAndBaseUrl(
  id: string,
  existingOpts: Record<string, string>,
  existingKind: DokployServiceKind,
  /** The org system variable `_CONNECTOR_DOKPLOY_BASE_URL`, offered as the default when the target has no URL of its own (CAP-703). */
  storedBaseUrl?: string,
): Promise<DokployServiceUrlOk> {
  const ans = (await inquirer.prompt([
    {
      type: 'list',
      name: 'kind',
      message: 'Dokploy service kind:',
      theme: LIST_THEME,
      choices: [
        { name: 'Compose', value: 'compose' },
        { name: 'Application', value: 'application' },
      ],
      default: existingKind,
    },
    {
      type: 'input',
      name: 'baseUrl',
      message: 'Dokploy URL:',
      default: existingOpts.baseUrl ?? storedBaseUrl,
      validate: (v: string) => baseUrlProblem(v) ?? true,
      filter: (v: string) => v.trim(),
    },
  ] as any[])) as { kind: DokployServiceKind; baseUrl: string };
  return { ok: true, baseUrl: ans.baseUrl, kind: ans.kind, id };
}

/**
 * CAP-657 URL input: the Dokploy setup picker's ONE question, replacing the
 * old baseUrl → kind → composeId/applicationId sequence. Loops (always at a
 * TTY — this whole branch is terminal-only, see `TERMINAL_ONLY_SETUP`) until
 * a usable target is confirmed or the underlying id/URL genuinely can't be
 * resolved:
 *
 *  1. Ask for the service's Dokploy dashboard URL (or, still, a bare id).
 *  2. A bare id (no `scheme://`) falls back to asking kind + base URL, same
 *     shape as before this URL question existed — no verification, exactly
 *     like today's behavior for a hand-typed id.
 *  3. Anything that looks like a URL is parsed with `parseDokployServiceUrl`.
 *     A parse failure is a coded refusal (`DOKPLOY_URL_INVALID`), shown and
 *     re-asked — never silently downgraded to "treat it as an id" once the
 *     input clearly claimed to be a URL.
 *  4. A successful parse is VERIFIED against the live API
 *     (`compose.one`/`application.one`) before being trusted: a 404 is a
 *     coded refusal (`DOKPLOY_SERVICE_NOT_FOUND`), re-asked the same way;
 *     any other API problem (no key yet, unauthorized, unreachable, …) is
 *     never a hard block — it's logged and the parsed URL is saved as
 *     entered, same trust level as the bare-id path always had.
 *  5. A verified service is named back to the user ("Use "<name>" (<project>
 *     · <environment>) as this target?") for a yes/no confirmation before
 *     being saved — declining loops back to step 1 instead of saving.
 *
 * Re-editing an existing target prefills the URL question with the id alone
 * (never the full old URL): the saved fields are `baseUrl` +
 * `composeId`/`applicationId` only — no `projectId`/`environmentId` is ever
 * persisted (`DokployOptions` has never carried them), so a full dashboard
 * URL genuinely cannot be reconstructed from what's on disk. Prefilling the
 * id keeps a plain Enter-to-continue re-edit working exactly as it always
 * has (step 2's bare-id path, defaulted to the existing baseUrl/kind).
 */
export async function resolveDokployServiceOptions(
  existingOpts: Record<string, string>,
  orgId: string | undefined,
): Promise<DokployServiceUrlOk> {
  const existingKind: DokployServiceKind =
    existingOpts.applicationId && !existingOpts.composeId ? 'application' : 'compose';
  const existingId = existingOpts.composeId ?? existingOpts.applicationId;

  const askUrlOrId = async (): Promise<string> => {
    const ans = (await inquirer.prompt([
      {
        type: 'input',
        name: 'serviceUrl',
        // COPY-FLAG: minimal neutral wording.
        message: 'Dokploy service URL (paste the dashboard link for this app or compose service, or its id):',
        default: existingId,
        validate: (v: string) => (v.trim() ? true : 'required'),
        filter: (v: string) => v.trim(),
      },
    ])) as { serviceUrl: string };
    return ans.serviceUrl;
  };

  // No mutable loop state: each iteration either returns or recurses on the
  // next answer, so retries never need a reassigned local.
  const resolve = async (): Promise<DokployServiceUrlOk> => {
    const answer = await askUrlOrId();

    if (isBareDokployId(answer)) {
      return askDokployKindAndBaseUrl(answer, existingOpts, existingKind, await storedDokployBaseUrl(orgId));
    }

    const parsed = parseDokployServiceUrl(answer);
    if (!parsed.ok) {
      // COPY-FLAG: minimal neutral wording.
      console.error(`${RED('✗')} ${parsed.code}: ${parsed.reason}`);
      console.error(`  Paste the Dokploy dashboard link for this app or compose service, or just its id.`);
      return resolve();
    }

    // Validator finding (key exposure): verifying sends the resolved Dokploy
    // API key to `parsed.baseUrl` as an `x-api-key` header — confirm the
    // HOST before that happens whenever it's not the host the existing
    // target (if any) already trusted. A brand-new target (no
    // `existingOpts.baseUrl` at all) always confirms; re-editing a target
    // whose URL parses to the SAME host never re-asks.
    const parsedHost = hostOf(parsed.baseUrl);
    const existingHost = hostOf(existingOpts.baseUrl);
    const asks = parsedHost !== undefined && parsedHost !== existingHost;
    if (asks) {
      const { proceed } = (await inquirer.prompt([
        {
          type: 'confirm',
          name: 'proceed',
          // COPY-FLAG: minimal neutral wording.
          message: `Capy will send your Dokploy API key to ${parsedHost} to check this service. Continue?`,
          default: true,
        },
      ])) as { proceed: boolean };
      if (!proceed) return resolve();
    }

    const apiKey = await resolveDokployApiKeyForPicker(existingOpts.tokenEnv, orgId, { value: parsed.baseUrl, approved: asks });
    if (!apiKey.ok) {
      // COPY-FLAG: minimal neutral wording.
      console.log(`  ${DIM('Could not verify against Dokploy yet (no usable API key) — saving as entered.')}`);
      return parsed;
    }

    const client = createDokployClient(parsed.baseUrl, apiKey.value);
    const verification = await verifyDokployService(client, parsed.kind, parsed.id);
    if (!verification.ok) {
      if (verification.error.code === 'not_found') {
        // COPY-FLAG: minimal neutral wording.
        console.error(
          `${RED('✗')} ${ERROR_CODES.DOKPLOY_SERVICE_NOT_FOUND}: no ${parsed.kind} service with that id at ${parsed.baseUrl}.`,
        );
        console.error(`  Check the link and try again.`);
        return resolve();
      }
      // COPY-FLAG: minimal neutral wording.
      console.log(
        `  ${DIM(`Could not verify against Dokploy (${verification.error.code}) — saving as entered.`)}`,
      );
      return parsed;
    }

    const label = verification.value.name || verification.value.appName || parsed.id;
    const envLabel = await resolveDokployEnvironmentLabel(client, verification.value.environmentId);
    const suffix = envLabel ? ` ${DIM(`(${envLabel})`)}` : '';
    const { confirmed } = (await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirmed',
        // COPY-FLAG: minimal neutral wording.
        message: `Use "${label}"${suffix} as this target?`,
        default: true,
      },
    ])) as { confirmed: boolean };
    return confirmed ? parsed : resolve();
  };

  const resolved = await resolve();
  await offerSaveEnteredDokployUrl(orgId, resolved.baseUrl, existingOpts.baseUrl);
  return resolved;
}

/**
 * CAP-703: the URL the person typed at the setup prompt is offered to the org (the system variable
 * `_CONNECTOR_DOKPLOY_BASE_URL`) through the shared resolver's save path: only when the variable is unset and the
 * caller is an org admin, never overwriting. A URL the target already had is not "entered", so it is left alone.
 * Never fails the setup.
 */
async function offerSaveEnteredDokployUrl(orgId: string | undefined, baseUrl: string, existingBaseUrl: string | undefined): Promise<void> {
  if (orgId === undefined || baseUrl === existingBaseUrl) return;
  try {
    const { offerSaveAskedBaseUrl, realBaseUrlStoreOpener } = await import('../dokployBaseUrl');
    await offerSaveAskedBaseUrl({ baseUrl, openStore: realBaseUrlStoreOpener(orgId, false) });
  } catch {
    // Best effort: a failed offer never fails the target setup.
  }
}

export async function dokployOptions({ existingOpts, orgId }: TargetSetup) {
  // The API token itself is never asked for or saved here. CAP-664: the
  // org system store's _TARGET_DOKPLOY_API_KEY entry (CAP-679 follow-up:
  // deploy's OWN direction — see `dokployApi.ts#DOKPLOY_TARGET_SECRET_NAME`)
  // is the default source now — no tokenEnv question for a NEW target. An
  // EXISTING target's own tokenEnv (saved before the system store existed,
  // or set via `--token-env`) is carried through untouched: re-entering
  // this picker must never silently drop it.
  //
  // CAP-657 URL input follow-up: what used to be three questions (baseUrl,
  // kind, composeId/applicationId) is now ONE — the service's Dokploy
  // dashboard URL, parsed and verified against the live API — with the old
  // three-question shape still reachable as a fallback for a bare id. See
  // `resolveDokployServiceOptions`'s own doc for the full decision tree.
  const resolved = await resolveDokployServiceOptions(existingOpts, orgId);
  const result: Record<string, unknown> =
    resolved.kind === 'compose'
      ? { baseUrl: resolved.baseUrl, composeId: resolved.id }
      : { baseUrl: resolved.baseUrl, applicationId: resolved.id };
  return existingOpts.tokenEnv ? { ...result, tokenEnv: existingOpts.tokenEnv } : result;
}
