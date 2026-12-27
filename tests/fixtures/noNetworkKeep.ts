/** Preload for signInLink.test.ts: Keep hands out a pairing, every poll is still pending, and nothing leaves this computer. */
globalThis.fetch = (async (input: string | URL | Request) =>
  String(input instanceof Request ? input.url : input).includes('/auth/device/authorize')
    ? Response.json({ device_code: 'd1', user_code: 'ABCD-EFGH', verification_uri: 'https://keep.example', expires_in: 300, interval: 5 })
    : Response.json({}, { status: 404 })) as unknown as typeof fetch;
