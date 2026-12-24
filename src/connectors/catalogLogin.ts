import { challengeIn } from '../portable/toolLogin';
import { installed } from '../portable/transportPolicy';
import { validPairingReply } from '../conversation/terminalPairing';
import { createHash } from 'node:crypto';
import { EventEmitter, on } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { AuthService } from '../auth/authService';
import { getGlobalCapyDir } from '../config/globalConfig';
import { activeConnectorDeployment, selectedDeployment } from '../config/connectorDeployment';

type Pin = Readonly<{id:string;version:number;sha256:string}>;
type Tool = Readonly<{name:string;version:string;file:string;cwd:string;env:Readonly<Record<string,string>>}>;
const refuse=():never=>{throw new Error('CONNECTOR_RELEASE_UNAVAILABLE');};

// The catalog server never supplies the trust decision. This pilot uses
// separately installed, owner-only pins for reviewed built-ins.
// Organization drafts are not executable through this path.
export function installedRelease(id:string):Pin|null {
  try {
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(id) || !selectedDeployment()) return null;
    const dir=join(getGlobalCapyDir(),'catalog-pins');
    const path=join(dir,id+'.json');
    const directory=lstatSync(dir);
    const file=lstatSync(path);
    if (!directory.isDirectory() || !file.isFile() || file.nlink!==1 || file.size>512 ||
      [directory,file].some(info=>info.uid!==process.getuid?.() || (info.mode & 0o077)!==0)) return null;
    const pin=JSON.parse(readFileSync(path,'utf8')) as Pin;
    return pin.id===id && Number.isSafeInteger(pin.version) && pin.version>0 &&
      /^[a-f0-9]{64}$/.test(pin.sha256) ? {id,version:pin.version,sha256:pin.sha256} : null;
  } catch { return null; }
}

type LoginSpec = Readonly<{
  id:string;service:string;version:number;connector:number;
  tools:readonly Readonly<{name:string;exact:string}>[];
  hosts:readonly string[];
  auth:Readonly<{kind:string;tool:string;run:readonly string[];terminal:boolean;maxAttempts:number;challenge:string;response:string}>;
  operations:Readonly<{login:Readonly<{script:string}>}>;
}>;

export async function loadLogin(pin:Pin,tool:Pick<Tool,'name'|'version'>) {
  if (installedRelease(pin.id)?.sha256!==pin.sha256) return refuse();
  const { api } = activeConnectorDeployment();
  const authService=new AuthService(api,true);
  if (!(await authService.authenticateSilent()).success) return refuse();
  const session=await authService.getValidToken();
  if (!session) return refuse();
  const response=await fetch(api+'/connector-releases/'+pin.id+'/'+pin.version,{
    headers:{Authorization:'Bearer '+session.access_token},redirect:'error',signal:AbortSignal.timeout(12000),
  });
  if (!response.ok || !response.body) return refuse();
  const reader=response.body.getReader();
  const read=async(prefix:Buffer):Promise<Buffer>=>{
    const next=await reader.read();
    if (next.done) return prefix;
    if (prefix.length+next.value.byteLength>65536) { await reader.cancel(); return refuse(); }
    return read(Buffer.concat([prefix,next.value]));
  };
  const bytes=await read(Buffer.alloc(0));
  if (createHash('sha256').update(bytes).digest('hex')!==pin.sha256) return refuse();
  const {spec,scripts}=JSON.parse(bytes.toString('utf8')) as Readonly<{spec:LoginSpec;scripts:Readonly<Record<string,string>>}>;
  const {auth}=spec;
  if (spec.connector!==1 || spec.id!==pin.id || spec.service!==pin.id || spec.version!==pin.version ||
    spec.tools.length!==1 || spec.tools[0].name!==tool.name || spec.tools[0].exact!==tool.version ||
    auth.kind!=='tool_login' || auth.tool!==tool.name || auth.terminal!==true || auth.response!=='sealed_verification_code' ||
    !Number.isInteger(auth.maxAttempts) || auth.maxAttempts<1 || auth.maxAttempts>3 ||
    !Array.isArray(auth.run) || auth.run[0]!==tool.name || auth.run.length>20 ||
    auth.run.some(arg=>typeof arg!=='string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(arg))) return refuse();
  const profiles=installed.filter(p=>p.protocol==='terminal-pairing' && p.legacy?.service===spec.service &&
    p.tool===tool.name && p.exact===tool.version && p.endpoint===auth.challenge &&
    p.cli.login.length===auth.run.length-1 && p.cli.login.every((arg,i)=>arg===auth.run[i+1]));
  const [profile]=profiles;
  if (profiles.length!==1 || profile.protocol!=='terminal-pairing') return refuse();
  const page=new URL(auth.challenge);
  if (page.protocol!=='https:' || page.username || page.password || page.port || !spec.hosts.includes(page.hostname)) return refuse();
  const path=spec.operations.login.script;
  const module=scripts[path]?.replace(/^(?:\s*\/\/[^\r\n]*[\r\n]+)*\s*/, '');
  const prefix='export default function login(';
  if (!/^ops\/[a-z][a-z0-9-]*\.mjs$/.test(path) || !module?.startsWith(prefix)) return refuse();
  // Only the digest above establishes trust. The VM limits execution time,
  // not authority. The operation sees data, never the process or reply.
  const transition=new Script('JSON.stringify(('+module.slice('export default '.length)+')(JSON.parse(frame)))');
  return {auth,transition,profile};
}

type Frame=Readonly<{kind:'wait'|'stop'|'repeat'|'ask';url?:string}>;
type Prompt=(url:string,attempt:number)=>Promise<string|null>;
export async function runLogin(pin:Pin,tool:Tool,prompt:Prompt,deadline:number) {
  const {auth,transition,profile}=await loadLogin(pin,tool);
  const challenge={base:profile.endpoint,session:profile.sessionParam,publicKey:profile.publicKeyParam};
  if (Date.now()>=deadline || installedRelease(pin.id)?.sha256!==pin.sha256) return false;
  const terminal=await import('@lydell/node-pty');
  const child=terminal.spawn(tool.file,auth.run.slice(1),{cwd:tool.cwd,env:{...tool.env},cols:160,rows:40,name:'xterm-256color'});
  const stream=new EventEmitter();
  const events=on(stream,'frame');
  const data=child.onData(value=>stream.emit('frame',{value}));
  const end=child.onExit(({exitCode})=>stream.emit('frame',{exitCode}));
  const timer=setTimeout(()=>{child.kill();stream.emit('frame',{exitCode:1});},Math.max(1,deadline-Date.now()));
  const step=async(transcript='',attempt=0,url?:string):Promise<boolean>=>{
    const next=await events.next();
    if (next.done || Date.now()>=deadline) return false;
    const frame=next.value[0];
    if (frame.exitCode!==undefined) return attempt>0 && frame.exitCode===0;
    const text=transcript+frame.value;
    if (text.length>65536) return false;
    const action=JSON.parse(transition.runInNewContext({frame:JSON.stringify({auth,transcript:text,attempt})},
      {timeout:100,contextCodeGeneration:{strings:false,wasm:false}})) as Frame;
    if (action.kind==='wait') return step(text,attempt,url);
    const target=action.kind==='ask' && !attempt ? action.url : action.kind==='repeat' ? url : undefined;
    if (!target || !target.startsWith(auth.challenge+'?') || attempt>=auth.maxAttempts) return false;
    if (/\s/.test(target) || !challengeIn(target,challenge,profile.pairing,profile.params)) return false;
    const reply=await prompt(target,attempt+1);
    if (!reply || !validPairingReply(reply,profile.pairing) || Date.now()>=deadline ||
        installedRelease(pin.id)?.sha256!==pin.sha256) return false;
    child.write(reply+'\r');
    return step('',attempt+1,target);
  };
  try { return await step(); }
  finally {
    clearTimeout(timer);
    data.dispose(); end.dispose();
    await events.return?.();
    try { child.kill(); } catch { /* already exited */ }
  }
}
