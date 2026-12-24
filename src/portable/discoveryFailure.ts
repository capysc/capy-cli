// Only fixed host classifications may cross the receipt boundary.
const codes = [
  'DISCOVERY_TOOL_FAILED',
  'DISCOVERY_RESPONSE_INVALID',
  'SOURCE_IDENTITY_INVALID',
  'SOURCE_DISPLAY_UNSAFE',
  'SOURCE_UNAVAILABLE',
] as const;
export type DiscoveryCode = typeof codes[number];
export const discoveryCode = (value: unknown) => codes.find(code => code === value);

export class DiscoveryFailure extends Error {
  constructor(readonly code: DiscoveryCode) {
    super(code);
  }
}
