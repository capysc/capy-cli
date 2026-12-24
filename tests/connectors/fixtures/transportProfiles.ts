import { readProfiles } from '../../../src/portable/transportPolicy';
import { rawProfiles } from './transportExamples';

export const profiles = readProfiles({ version: 1, profiles: rawProfiles });
const [, previous, pairing, browser] = profiles;
if (profiles.length !== 4 || previous.protocol !== 'oauth-pkce' ||
    pairing.protocol !== 'terminal-pairing' || browser.protocol !== 'oauth-pkce')
  throw Error('Unexpected test transport capabilities');
export const oldOAuth = previous;
export const terminal = pairing;
export const oauth = browser;
export const base = new URL(browser.endpoint).origin;
