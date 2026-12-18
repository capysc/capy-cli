import type { Turn } from '../conversation/protocol';

type Challenge = Extract<Turn, { kind: 'provider-auth' }>;

// CAP-1106 principle: only the vendor writes its login. Project a single
// bounded challenge out of the PTY. Never forward the tool's output stream.
export function challenge(text: string): Challenge | null {
  const matched = text.match(/https:\/\/supabase\.com\/dashboard\/cli\/login\?[^\s\x1b]+/g);
  if (matched?.length !== 1) return null;
  const url = new URL(matched[0]!);
  const params = url.searchParams;
  const session = params.get('session_id') ?? '';
  const publicKey = params.get('public_key') ?? '';
  if (url.hash || [...params].length !== 3 || params.get('token_name') !== 'Capy'
    || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session)
    || !/^04[a-f0-9]{128}$/.test(publicKey)) return null;
  return { kind:'provider-auth', id:'vendor-login', provider:'supabase', session, publicKey };
}
