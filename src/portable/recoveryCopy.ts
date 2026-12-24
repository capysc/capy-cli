type Reason = 'permission' | 'scope' | 'denied' | 'expired' | 'unavailable' | 'limited' | 'source' | 'signin';
type Stage = 'signin' | 'discover' | 'inspect' | 'read' | 'issue';
type RecoveryCopy = Readonly<{ question: string; detail: string; action: string }>;

// Never echo an arbitrary connector label or a provider response in a recovery prompt.
export function recoveryCopy(_label: string, reason: Reason, stage: Stage, status?: number): RecoveryCopy {
  const provider = 'the provider';
  const subject = 'The provider';
  const source = 'source';
  const operation = {
    signin: 'sign in',
    discover: 'list available ' + source + 's',
    inspect: 'check the selected ' + source,
    read: 'read settings for the selected ' + source,
    issue: 'issue a credential',
  }[stage];
  const code = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? ' (HTTP ' + status + ')' : '';
  const retry = (detail: string): RecoveryCopy => ({
    question: 'Sign in to ' + provider + ' again?',
    detail,
    action: 'Sign in again',
  });
  switch (reason) {
    case 'permission':
      return retry(subject + ' refused permission to ' + operation + code +
        '. Sign in again, choose the correct account, and use a role with the required access.');
    case 'scope':
      return retry('The permissions you approved don’t allow Capy to ' + operation + code + '. ' +
        'Sign in again and review only the permissions needed for this operation.');
    case 'denied':
      return retry('Access to ' + provider + ' was declined' + code +
        '. Sign in again to review the request and choose the correct account.');
    case 'expired':
      return retry('Capy could no longer use your session with ' + provider + ' to ' + operation + code +
        '. Sign in again to renew access.');
    case 'source':
      return retry('The selected ' + source + ' isn’t available to this account on ' + provider + code +
        '. Sign in with an account that can access it.');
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

export function ambiguousIssueCopy(_label: string): RecoveryCopy {
  const provider = 'the provider';
  return {
    question: 'Check whether the credential was saved on this device?',
    detail: 'Capy can’t confirm whether ' + provider + ' issued the credential. This check only looks for a saved credential on this device. It won’t issue another one. You can also cancel and check your credentials with ' + provider + '.',
    action: 'Check saved credential',
  };
}
