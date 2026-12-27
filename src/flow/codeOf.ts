/** Only a code ever leaves a flow. A message could quote a provider's reply, so it is never read. */
export const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : 'FLOW_FAILED';
