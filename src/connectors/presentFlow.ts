import { openScreen } from '../ui/openScreen';
import { presentOnTailnet } from './tailnetHandoff';

/** Agents relay the Keep navigation while stdout remains the final command result. */
export async function presentFlow(url: string, options: Readonly<{ tailscale?: boolean; json?: boolean }>) {
  if (options.tailscale) return presentOnTailnet(url);
  if (options.json) {
    console.error(JSON.stringify({ code: 'CONVERSATION_OPEN', elicitation: { kind: 'link', url } }));
  } else if (!(await openScreen(url, { kind: 'handoff' })).opened) {
    throw new Error('HANDOFF_UNAVAILABLE');
  }
  return async () => undefined;
}
