const isCode = (x: unknown): x is string => typeof x === 'string' && /^[A-Z][A-Z_]+$/.test(x);

/** Only a code ever leaves a flow. A message could quote a provider's reply. */
export const codeOf = (error: unknown): string => {
  if (!(error instanceof Error)) return 'FLOW_FAILED';
  if ('code' in error && isCode(error.code)) return error.code;
  return isCode(error.message) ? error.message : 'FLOW_FAILED';
};
