export enum TransportStatus {
  Pending = 'pending',
  Redeemed = 'redeemed',
  Expired = 'expired',
  Unknown = 'unknown',
}

export type TransportStatusResult =
  | { readonly kind: TransportStatus.Pending; readonly expiresAt: string }
  | { readonly kind: TransportStatus.Redeemed }
  | { readonly kind: TransportStatus.Expired }
  | { readonly kind: TransportStatus.Unknown };
