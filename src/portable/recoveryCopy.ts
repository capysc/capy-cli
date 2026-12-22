type Reason = 'permission' | 'scope' | 'denied' | 'expired' | 'unavailable' | 'limited' | 'source' | 'signin' | 'noEligibleSource' | 'differentSource';
type Stage = 'signin' | 'discover' | 'inspect' | 'read' | 'issue';
type RecoveryCopy = Readonly<{ question: string; detail: string; action: string }>;

// Never echo an arbitrary connector label or a provider response in a recovery prompt.
const providerName = (label: string) =>
  label === 'Resend' ? 'Resend' : label === 'Supabase' ? 'Supabase' : 'the provider';

export function recoveryCopy(label: string, reason: Reason, stage: Stage, status?: number, resource?: string): RecoveryCopy {
  const provider = providerName(label);
  const subject = provider === 'the provider' ? 'The provider' : provider;
  const source = provider === 'Resend' ? 'sending domain' : provider === 'Supabase' ? 'project' : 'source';
  const required = resource && /^[a-z][a-z0-9_-]{0,31}$/.test(resource) ? resource.replace(/[_-]/g,' ') : source;
  const operation = {
    signin: 'sign in',
    discover: 'list available ' + source + 's',
    inspect: 'check the selected ' + source,
    read: 'read settings for the selected ' + source,
    issue: 'create an API key',
  }[stage];
  const code = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? ' (HTTP ' + status + ')' : '';
  const retry = (detail: string): RecoveryCopy => ({
    question: 'Sign in to ' + provider + ' again?',
    detail,
    action: 'Sign in again',
  });
  switch (reason) {
    case 'noEligibleSource':
    case 'differentSource':
      return {
        question: 'Choose the ' + required + ' during sign-in?',
        detail: reason === 'noEligibleSource'
          ? 'This connector requires a ' + required + '. None was available in the current session.'
          : 'This session does not include the ' + required + ' saved with this connector.',
        action: 'Sign in again',
      };
    case 'permission':
      return retry(subject + ' refused permission to ' + operation + code +
        '. Sign in again, choose the correct team, and use a different role or account with the required access.');
    case 'scope':
      return retry('The permissions you approved don’t allow Capy to ' + operation + code + '. ' +
        (provider === 'Resend'
          ? 'This Resend connector needs Full access to read domains and manage API keys. Sign in again and review the request for the correct team.'
          : 'Sign in again and review the permissions requested by the connector.'));
    case 'denied':
      return retry('Access to ' + provider + ' was declined' + code +
        '. Sign in again to review the request and choose the correct team.');
    case 'expired':
      return retry('Capy could no longer use your session with ' + provider + ' to ' + operation + code +
        '. Sign in again to renew access.');
    case 'source':
      return retry('The selected ' + source + ' isn’t available to this account on ' + provider + code +
        '. Sign in with an account on the team that owns it.');
    case 'unavailable':
      return retry('Capy couldn’t complete the request to ' + operation + ' with ' + provider + code +
        '. Wait a moment, then sign in again.');
    case 'limited':
      return retry(subject + ' temporarily limited requests to ' + operation + code +
        '. Wait for the limit to reset, then sign in again.');
    case 'signin':
      return retry('Sign-in to ' + provider + ' didn’t finish' + code +
        '. Sign in again and complete the approval in your browser.');
  }
}

export function ambiguousIssueCopy(label: string): RecoveryCopy {
  const provider = providerName(label);
  return {
    question: 'Check whether the key was saved on this device?',
    detail: 'Capy can’t confirm whether ' + provider + ' created the API key. This check only looks for a saved key on this device. It won’t create another key. You can also cancel and check the API keys in ' + provider + '.',
    action: 'Check saved key',
  };
}
