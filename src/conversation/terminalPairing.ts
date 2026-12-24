// A reviewed transport narrows opaque values that are safe in a C1 turn,
// a URL parameter or one line of PTY input. Never trust a tool's own pattern.
export type PairingRules = Readonly<{
  sessionPattern: string;
  publicKeyPattern: string;
  replyPattern: string;
}>;

function matches(value: string, pattern: string) {
  return new RegExp(pattern, 'u').exec(value)?.[0] === value;
}

// Reserve nine characters in the 64-character C1 answer ID for 'vendor-' and '-1'.
export const validPairingChallenge = (session: string, publicKey: string, rules: PairingRules) =>
  /^[a-zA-Z0-9_-]{1,55}$/.test(session) && /^[a-zA-Z0-9._~-]{1,512}$/.test(publicKey) &&
  matches(session, rules.sessionPattern) && matches(publicKey, rules.publicKeyPattern);

export const validPairingReply = (reply: string, rules: PairingRules) =>
  /^[a-zA-Z0-9._~-]{1,180}$/.test(reply) && matches(reply, rules.replyPattern);
