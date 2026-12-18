export const domainPattern = '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$';
export const validSendingDomain = (s:string) => s.length<=128 && new RegExp(domainPattern).test(s);

// Bound to the CLI's pending turn and destination name, never a discriminator
// supplied by the page. A format check cannot authenticate a vendor credential.
export function validDashboardValue(turn:string,name:string,text:string):boolean {
  if (/^publishable-[1-9][0-9]*$/.test(turn))
    return /^sb_publishable_[A-Za-z0-9_-]{16,256}$/.test(text);
  if (/^resend-sending-[1-9][0-9]*$/.test(turn))
    return /(?:^|_)RESEND_API_KEY$/.test(name) && /^re_[A-Za-z0-9_-]{20,128}$/.test(text);
  if (/^resend-sender-[1-9][0-9]*$/.test(turn)) {
    const [local,domain,...rest] = text.split('@');
    return /(?:^|_)EMAIL_FROM_ADDRESS$/.test(name) && !rest.length && !!domain &&
      /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]{0,63}$/.test(local) && !local.endsWith('.') && !local.includes('..') &&
      validSendingDomain(domain);
  }
  return false;
}
