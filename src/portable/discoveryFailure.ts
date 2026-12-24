// Only fixed host classifications may cross the receipt boundary.
const codes = [
  'GUIDED_POLICY_UNAVAILABLE',
  'DISCOVERY_TOOL_FAILED',
  'DISCOVERY_RESPONSE_INVALID',
  'SOURCE_IDENTITY_INVALID',
  'SOURCE_UNAVAILABLE',
] as const;
export type DiscoveryCode = typeof codes[number];
export const discoveryCode = (value: unknown) => codes.find(code => code === value);

// Provider issuance and application storage have distinct commit points.
// Only confirmed new issuance may carry either classification.
const storageCodes = ['CREDENTIAL_ISSUED_NOT_STORED', 'CREDENTIAL_ISSUED_STORAGE_UNCONFIRMED'] as const;
export const storageCode = (value: unknown) => storageCodes.find(code => code === value);
export type ReceiptCode = DiscoveryCode | typeof storageCodes[number];
export class CredentialStorageFailure extends Error {
  constructor(readonly code: typeof storageCodes[number]) {
    super(code);
  }
}

export class DiscoveryFailure extends Error {
  constructor(readonly code: DiscoveryCode) {
    super(code);
  }
}
