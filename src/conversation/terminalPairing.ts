// C1's sealed terminal pairing wire has one supported challenge shape.
// These bounds mirror Keep's provider-auth decoder. The reviewed tool and
// grant still supply the URL and the parameter names.
export const validPairingChallenge = (session: string, publicKey: string) =>
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session) &&
  /^04[a-f0-9]{128}$/.test(publicKey);
export const validPairingReply = (reply: string) => /^[A-Za-z0-9-]{4,32}$/.test(reply);
