/**
 * `capy --remote`: sign this machine in from another device, with a link, a code and a QR.
 *
 * The ordinary sign-in opens a browser and waits for it to call back to `localhost`. On a remote machine, a VM or a
 * container that callback never arrives. This runs a device grant against `/auth/device/session/*` instead: the
 * approval happens on the identity provider's own device page, on any device, and this process polls for it.
 *
 * It only signs in. No key pair is made, nothing goes through Keep, and no key file is read or written: bringing keys
 * to a machine is `capy pair`. The account that comes back is confirmed the same way `capy pair` confirms it, and the
 * session is installed the same way.
 */
import { authorizeDevice, DeviceGrantFlow } from '../auth/deviceGrant';
import { resolveActiveUrl } from '../config/profileConfig';
import { confirmAndInstallSession, presentAndAwaitApproval } from './pairCommand';
import { refuseError } from './pairingRefusal';

/** Shown in front of the link, above the code. */
const REMOTE_LINK_LABEL = 'Sign in from another device and confirm the following code below:';

export interface RemoteSignInOptions {
  readonly apiUrl?: string;
  readonly devMode?: boolean;
}

export async function remoteSignInCommand(options: RemoteSignInOptions = {}): Promise<void> {
  try {
    // Same precedence ServiceClient's constructor uses: explicit override wins, otherwise the profile chain.
    const apiUrl = options.apiUrl || resolveActiveUrl(options.devMode === true);
    const requestedAtMs = Date.now();
    const authorize = await authorizeDevice(apiUrl, null, DeviceGrantFlow.Session);

    const exchange = await presentAndAwaitApproval({
      apiUrl,
      authorize,
      deviceLink: authorize.verification_uri_complete ?? authorize.verification_uri,
      linkLabel: REMOTE_LINK_LABEL,
      requestedAtMs,
      flow: DeviceGrantFlow.Session,
      json: false,
    });
    await confirmAndInstallSession(exchange, options);

    console.log('');
    console.log(`  Signed in as ${exchange.user.email}.`); // same wording `capy recover` already prints
    console.log('');
  } catch (err) {
    refuseError(err, false);
  }
}
