import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import type { ConversationRun } from '../conversation/engine';
import type { Turn } from '../conversation/protocol';

type Challenge = Extract<Turn, { kind: 'provider-auth' }>;
type Send = (turn: Challenge) => Promise<void>;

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

async function relay(output: AsyncIterator<Buffer>, send: Send, text = ''): Promise<boolean> {
  const chunk = await output.next();
  if (chunk.done) return false;
  const combined = text + chunk.value.toString('utf8');
  if (combined.length > 65536) return false;
  const turn = challenge(combined.slice(0, combined.lastIndexOf('\n') + 1));
  if (!turn) return relay(output, send, combined);
  await send(turn);
  return true;
}

// Host supplies the trusted CLI path and its dedicated home. Neither comes from a plan.
export function vendorSession(binary: string, home: string) {
  const options = {
    cwd: home,
    env: { HOME: home, SUPABASE_HOME: home + '/.supabase', PATH: '/usr/bin:/bin', DO_NOT_TRACK: '1' },
  };
  const inspect = () => spawnSync(binary, ['projects','list','--output-format','json'], {
    ...options, timeout:15000, stdio:'ignore',
  }).status === 0;
  const login = async (send: Send, signal: AbortSignal) => {
    if (process.platform !== 'darwin' || signal.aborted || !binary.startsWith('/')) return false;
    const child = spawn('/usr/bin/script', ['-q','/dev/null',binary,'login','--no-browser','--name','Capy'], {
      ...options, detached:true, stdio:['ignore','pipe','ignore'],
    });
    const stop = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already stopped */ }
      }
    };
    const done = once(child,'exit').then(([code])=>code === 0,()=>false);
    signal.addEventListener('abort', stop, {once:true});
    try {
      const sent = await relay(child.stdout[Symbol.asyncIterator](),send);
      return sent && await done && !signal.aborted && inspect();
    } catch { return false; }
    finally { signal.removeEventListener('abort',stop); stop(); }
  };
  return { inspect, login };
}

// Use this step inside runInFlow. The caller still owns the outcome and must
// re-read the approved plan and scope after the vendor returns.
export async function signInStep(
  run: Pick<ConversationRun,'send'>,
  vendor: ReturnType<typeof vendorSession>,
  signal: AbortSignal,
) {
  if (signal.aborted) return false;
  const ok = vendor.inspect() || await vendor.login(async turn => {
    await run.send('turn',{v:1,turn});
  },signal);
  return ok && !signal.aborted;
}

// Only a dedicated login flow can end here. Success conveys no connector grant.
export async function authenticateInFlow(
  run: Pick<ConversationRun,'send'|'end'>,
  vendor: ReturnType<typeof vendorSession>,
  signal: AbortSignal,
) {
  const signedIn = await signInStep(run,vendor,signal).catch(() => false);
  const ended = await run.end(signedIn ? 'succeeded' : 'failed',
    { provider:'supabase', signedIn, stored:false, tested:false, deployed:false },
    signedIn ? undefined : 'PROVIDER_SIGN_IN_INCOMPLETE');
  return { signedIn, ended };
}
