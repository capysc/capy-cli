import { openScreen } from '../ui/openScreen';

/** Agents relay the Keep navigation while stdout remains the final command result. */
export async function presentFlow(
  url: string,
  options: Readonly<{ json?: boolean; openBy?: string; endsAt?: string }>,
) {
  if (options.json && process.env.CAPY_CONTINUOUS_ID && process.send && process.connected) {
    process.send({code:'CONVERSATION_OPEN',elicitation:{kind:'link',url,open_by:options.openBy,ends_at:options.endsAt}});
    return async () => undefined;
  }
  if (options.json) {
    console.error(
      JSON.stringify({
        code: 'CONVERSATION_OPEN',
        elicitation: { kind: 'link', url, open_by: options.openBy, ends_at: options.endsAt },
      }),
    );
  } else if (!(await openScreen(url, { kind: 'handoff' })).opened) {
    throw new Error('HANDOFF_UNAVAILABLE');
  }
  return async () => undefined;
}
