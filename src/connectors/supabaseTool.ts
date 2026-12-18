import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, privateDecrypt, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { getGlobalCapyDir } from '../config/globalConfig';
import type { ConversationRun } from '../conversation/engine';
import { challenge } from './vendorSession';

type Flow = Pick<ConversationRun, 'state'|'send'|'nextNumber'|'next'|'update'>;
type Login = NonNullable<ReturnType<typeof challenge>>;
type Result = Readonly<{ kind: 'value'; value: string } | { kind: 'signed_out'|'refused' }>;
const refused = { kind: 'refused' } as const;
const signedOut = { kind: 'signed_out' } as const;

// @supabase/cli-{darwin,linux}-arm64 3.6.0, verified against the npm archive integrity.
// Never resolve a binary from the project, generated connector or vendor response.
const pins = {
  darwin: { size:119481648, sha256:'3c1fd3e4a828be85b775eacf38533f97bb4c5c60d3719cd904d8b6de5a2a8d19' },
  linux: { size:144428024, sha256:'f714710699da82391fb5fd6c165c7992c656299553dcf8c025eebad2716f54f0' },
} as const;
const executable = () => {
  const path = join(getGlobalCapyDir(), 'tools', 'supabase-3.6.0');
  const pin = process.platform === 'linux' || process.platform === 'darwin' ? pins[process.platform] : null;
  if (!pin || process.arch !== 'arm64' || !isAbsolute(path)) return null;
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o022 || info.size !== pin.size) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex') === pin.sha256 ? path : null;
};
const local = (path: string, directory: boolean) => {
  const s = lstatSync(path);
  return s.uid === process.getuid?.() && !(s.mode & 0o077)
    && (directory ? s.isDirectory() : s.isFile() && s.nlink === 1 && s.size > 0 && s.size < 8192);
};

// A missing, masked, legacy or ambiguous key must never select another field.
export function publishableKey(payload: unknown): Result {
  if (!Array.isArray(payload)) return refused;
  const rows = payload.filter(row => row?.type === 'publishable');
  const value = rows.length === 1 ? rows[0].api_key : null;
  return typeof value === 'string' && /^sb_publishable_[A-Za-z0-9_-]{16,256}$/.test(value)
    ? {kind:'value', value} : refused;
}

export function openVendorReply(key: KeyObject, session: string, id: string, value: string): string | null {
  if (!/^[A-Za-z0-9_-]{342}$/.test(value)) return null;
  try {
    const code = privateDecrypt({key, oaepHash:'sha256', oaepLabel:Buffer.from(session + '/' + id + '/sealed')},
      Buffer.from(value,'base64url')).toString('utf8');
    return /^[A-Za-z0-9-]{4,32}$/.test(code) ? code : null;
  } catch { return null; }
}

async function ask(run: Flow, login: Login, attempt: number, deadline: number) {
  if (attempt > 3 || Date.now() >= deadline || run.state.pending || run.state.purpose !== 'setup') return null;
  const keys = generateKeyPairSync('rsa',{modulusLength:2048});
  const modulus = keys.publicKey.export({format:'jwk'}).n;
  if (!modulus) return null;
  const id = 'vendor-' + login.session + '-' + attempt;
  const pending = { id, n:run.nextNumber, goal:'connector', fingerprint:id, kind:'form', fields:[{name:'sealed'}] } as const;
  await run.send('turn',{v:1,turn:{...login,id,modulus,attempt}}, s=>({...s,pending}));
  const event = await run.next(deadline);
  if (event.kind !== 'answer' || event.question.fingerprint !== id || event.answer.turn !== id || Date.now() >= deadline) return null;
  run.update(s=>({...s,pending:null}));
  if (!('values' in event.answer) || Object.keys(event.answer.values).length !== 1) return null;
  return openVendorReply(keys.privateKey,login.session,id,event.answer.values.sealed ?? '');
}

export function supabaseTool(home: string) {
  const store = join(home,'.supabase');
  const token = join(store,'access-token');
  const opts = { cwd:home, env:{ PATH:'/usr/bin:/bin', HOME:home, SUPABASE_HOME:store,
    SUPABASE_NO_KEYRING:'1', DO_NOT_TRACK:'1', TERM:'xterm-256color' } };
  const valid = () => isAbsolute(home) && local(home,true) && (!existsSync(store) || local(store,true))
    && (!existsSync(token) || local(token,false));
  const read = async (ref: string, field: 'publishable'|'secret'): Promise<Result> => {
    try {
      if (!/^[a-z0-9]{20}$/.test(ref) || field !== 'publishable' || !valid()) return refused;
      const binary = executable();
      if (!binary) return refused;
      if (!existsSync(token)) return signedOut;
      const result = spawnSync(binary,['projects','api-keys','--remote='+ref,'--output','json'],
        {...opts,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:20000,maxBuffer:262144});
      if (result.status !== 0) return refused;
      return publishableKey(JSON.parse(result.stdout));
    } catch { return refused; }
  };
  const authenticate = async (run: Flow, deadline: number): Promise<boolean> => {
    try {
      if (!valid() || !Number.isFinite(deadline) || deadline <= Date.now() || existsSync(token)) return false;
      const binary = executable();
      if (!binary) return false;
      const helper = join(__dirname,'../../scripts/privateSupabaseLogin.py');
      const tool = spawn('/usr/bin/python3',['-I',helper,binary],{
        ...opts, stdio:['pipe','pipe','ignore'], timeout:Math.min(300000,deadline-Date.now()),
      });
      const ended = once(tool,'exit').then(([code])=>code===0,()=>false);
      tool.stdin.on('error',()=>tool.kill());
      const lines = createInterface({input:tool.stdout,terminal:false})[Symbol.asyncIterator]();
      const verify = async (login: Login, attempt: number): Promise<boolean> => {
        const next = await lines.next();
        if (next.done) return attempt > 1 && await ended && existsSync(token) && valid();
        if (next.value !== 'waiting' || tool.exitCode !== null) return false;
        const code = await ask(run,login,attempt,deadline);
        if (!code || tool.exitCode !== null || tool.stdin.destroyed || !valid()) return false;
        tool.stdin.write(code + '\n');
        return verify(login,attempt+1);
      };
      try {
        const start = await lines.next();
        const login = start.done ? null : challenge(start.value);
        if (!login) return false;
        tool.stdin.write('sealed\n');
        return await verify(login,1);
      } finally { if (tool.exitCode === null) tool.kill(); }
    } catch { return false; }
  };
  const projects = (): readonly SupabaseProject[] | null => {
    if (!valid()) return [];
    if (!existsSync(token)) return null;
    const binary = executable();
    if (!binary) return [];
    const result = spawnSync(binary,['projects','list','--output','json'],
      {...opts,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:20000,maxBuffer:1048576});
    return result.status === 0 ? parseProjects(JSON.parse(result.stdout)) : [];
  };
  return {authenticate,read,projects} as const;
}


export function supabaseAvailable(): boolean {
  try { return executable() !== null; } catch { return false; }
}

export type SupabaseProject = Readonly<{ref: string; name: string}>;

export function parseProjects(data: unknown): readonly SupabaseProject[] {
  if (!Array.isArray(data) || data.length > 150) return [];
  const rows = data.flatMap(row => {
    const ref = row?.ref ?? row?.id;
    if (typeof ref !== 'string' || !/^[a-z0-9]{20}$/.test(ref)) return [];
    const display = typeof row.name === 'string' ? row.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,64) : '';
    return [{ref,name:display || 'Supabase project'}];
  });
  return rows.length === data.length && new Set(rows.map(p=>p.ref)).size === rows.length ? rows : [];
}
