import { activeConnectorDeployment, tailnetPipeEnabled } from '../config/connectorDeployment';
import { sealedLinkOrigin, validSealedLocator } from '../conversation/sealedLink';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fstatSync, writeSync } from 'node:fs';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';

type Route = Readonly<{
  TCP?: Readonly<Record<string,{readonly HTTPS?: boolean}>>;
  Web?: Readonly<Record<string,{readonly Handlers?:Readonly<Record<string,{readonly Proxy?:string}>>}>>;
  AllowFunnel?: Readonly<Record<string,boolean>>;
  Foreground?: Readonly<Record<string,Route>>;
}>;
type State = Readonly<{
  BackendState:string; Self:Readonly<{DNSName:string; UserID:number; Tags?:readonly string[]}>;
  User:Readonly<Record<string,{readonly LoginName:string}>>;
}>;
const binary='/Applications/Tailscale.app/Contents/MacOS/tailscale';
const unavailable=():never=>{throw new Error('TAILSCALE_UNAVAILABLE');};
const status=<T>(args:readonly string[]):T=>{
  const r=spawnSync(binary,[...args,'--json'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000});
  if(r.status!==0) return unavailable();
  return JSON.parse(r.stdout);
};
const tree=()=>status<Route>(['serve','status']);
const all=(routes:Route)=>[routes,...Object.values(routes.Foreground??{})];
const occupied=(table:Readonly<Record<string,unknown>>|undefined,port:number)=>
  Object.keys(table??{}).some(k=>k.endsWith(':'+port));

export function selectHandoff(state:State,routes:Route) {
  const owner=state.User[state.Self.UserID]?.LoginName;
  const host=state.Self.DNSName.replace(/\.$/,'');
  if(state.BackendState!=='Running' || state.Self.Tags?.length || !owner || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host)) return unavailable();
  const port=Array.from({length:12},(_,i)=>3464+i).find(p=>all(routes).every(r=>
    !r.TCP?.[p] && !occupied(r.Web,p) && !occupied(r.AllowFunnel,p)));
  if(!port)return unavailable();
  return {owner,port,authority:host+':'+port};
}
const policy={
  'Cache-Control':'no-store',Connection:'close','Referrer-Policy':'same-origin',
  'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; form-action 'self' " + sealedLinkOrigin + "; base-uri 'none'",
  'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
};
type Handoff = ReturnType<typeof selectHandoff>;

// This process handles only a single owner-gated navigation. Authentication,
// approvals and answers remain inside the actual Keep conversation.
function verifyTarget(target:string) {
  const url = new URL(target);
  if(url.origin!==sealedLinkOrigin || url.pathname!=='/flow/conversation'
    || url.username || url.password) return unavailable();
  const value = url.searchParams.get('f');
  if (!value || url.search !== '?f=' + value) return unavailable();
  if (validSealedLocator(value) ? url.hash !== '' : value.includes('.') || !url.hash.startsWith('#k=')) return unavailable();
}
export function privateEntry(target:string, config:Handoff) {
  verifyTarget(target);
  const nonce=randomBytes(32).toString('hex');
  const expected='open='+nonce;
  const server=createServer({requestTimeout:5000,headersTimeout:5000},async(req,res)=>{
    const deny=()=>res.writeHead(403,policy).end();
    const h=req.headers;
    if(req.url!=='/connector' || h.host!==config.authority || h['tailscale-user-login']!==config.owner
      || h['x-forwarded-proto']!=='https' || !server.listening) return deny();
    if(req.method==='GET') return res.writeHead(200,{...policy,'Content-Type':'text/html; charset=utf-8'})
      .end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Capy Keep</title>'
        +'<h1>Capy connector</h1><p>Review the request in Keep. Only continue if you started it.</p>'
        +'<form method="post" action="/connector"><button name="open" value="'+nonce+'">Open Keep</button></form>');
    if(req.method!=='POST' || h.origin!=='https://'+config.authority || h['sec-fetch-dest']!=='document'
      || h['content-type']!=='application/x-www-form-urlencoded' || h['content-length']!==String(expected.length))return deny();
    try {
      const body=await text(req);
      if(body!==expected || !server.listening)return deny();
      server.close();
      return res.writeHead(303,{...policy,Location:target}).end();
    } catch {return deny();}
  });
  return server;
}

export async function presentOnTailnet(target:string) {
  if (new URL(target).origin !== activeConnectorDeployment().keep) return unavailable();
  // A VM without tailscaled can delegate only the one-use Keep navigation to its
  // trusted local host over an inherited anonymous pipe. Never stdout, a file or a terminal.
  if (process.platform === 'linux' && tailnetPipeEnabled()) {
    verifyTarget(target);
    const payload = Buffer.from(target + '\n');
    if (payload.length > 4096 || /[\r\n]/.test(target) || !fstatSync(3).isFIFO()
      || writeSync(3,payload) !== payload.length) return unavailable();
    return async () => undefined;
  }
  const config=selectHandoff(status<State>(['status']),tree());
  const server=privateEntry(target,config);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  if(!address || typeof address==='string'){server.close();return unavailable();}
  const proxy='http://127.0.0.1:'+address.port;
  const child=spawn(binary,['serve','--https='+config.port,proxy],{stdio:'ignore'});
  const ended=once(child,'exit').catch(()=>null);
  const timer=setTimeout(()=>server.close(),240000);
  const close=()=>{
    clearTimeout(timer);
    if(server.listening)server.close();
    if(child.exitCode===null && !child.signalCode)child.kill('SIGTERM');
  };
  server.once('close',close);
  process.once('exit',close);
  void ended.then(()=>{if(server.listening)server.close();});
  const ready=async(remaining:number):Promise<void>=>{
    if(!server.listening || remaining<1)return unavailable();
    await pause(150);
    const routes=tree();
    if(all(routes).some(r=>r.AllowFunnel?.[config.authority]))return unavailable();
    if(Object.values(routes.Foreground??{}).some(r=>r.TCP?.[config.port]?.HTTPS &&
      r.Web?.[config.authority]?.Handlers?.['/']?.Proxy===proxy))return;
    return ready(remaining-1);
  };
  try {
    await ready(12);
    console.error('Open Keep on your tailnet at https://'+config.authority+'/connector');
    return async () => { close(); await Promise.race([ended,pause(1500,undefined,{ref:false})]); };
  } catch {close();return unavailable();}
}
