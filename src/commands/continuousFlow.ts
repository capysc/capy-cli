import { discoveryCode, storageCode } from '../portable/discoveryFailure';
import { supportsDetachedFlow } from '../config/connectorDeployment';
// The existing Node Add/Edit process owns the C1 conversation. Other CLI
// invocations may observe public status and submit an eligible suggestion.
import { validPublicInput, type PublicInputKind } from '../portable/publicInputs';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Command } from 'commander';
import { getGlobalCapyDir } from '../config/globalConfig';

type Row = Readonly<Record<string,unknown>>;
type Step = Readonly<{ id:string; title:string; status:string }>;
type State = Readonly<{
  flow:string; revision:number; owner:number; steps:readonly Step[]; status:string;
  code?: import('../portable/discoveryFailure').ReceiptCode;
  connector:string; action:string; step?:string; conversation?:string; terminal?:boolean;
  request?:string; field?:string; inputKind?:PublicInputKind; account?:string; parent?:string; deadline?:number;
}>;
type Reply = Readonly<{step:string;request:string;ifRevision:string;value?:string;defer?:boolean}>;
const uuid=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x);
const row=(x:unknown):x is Row=>!!x&&typeof x==='object'&&!Array.isArray(x);
const fail=(code:string):never=>{throw Error(code)};
const root=()=>join(getGlobalCapyDir(),'active-plans');
const dir=(flow:string)=>uuid(flow)?join(root(),flow):fail('INVALID_FLOW');
const file=(flow:string)=>join(dir(flow),'public.json');
const socket=(flow:string)=>join(dir(flow),'answer');
const check=(path:string)=>{
  const info=lstatSync(path);
  if(!info.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0||
    realpathSync(path)!==realpathSync(getGlobalCapyDir())+path.slice(getGlobalCapyDir().length))fail('UNSAFE_FLOW_DIRECTORY');
};
function read(flow:string):State {
  if(!existsSync(file(flow)))return fail('FLOW_NOT_FOUND');
  check(dir(flow));
  const state=JSON.parse(readFileSync(file(flow),'utf8')) as State;
  if(state.flow!==flow || !Number.isSafeInteger(state.revision))return fail('INVALID_FLOW');
  return state;
}
const visible=({owner,...state}:State)=>{
  if(!state.terminal){
    try {process.kill(owner,0)}catch{return {...state,status:'unconfirmed',terminal:true}}
  }
  return state;
};
export const continuousId=()=>uuid(process.env.CAPY_CONTINUOUS_ID)?process.env.CAPY_CONTINUOUS_ID:undefined;

// Persist only public metadata. No link, candidate, secret or raw CLI output.
export function recordProgress(e:Row) {
  const flow=continuousId();
  if(!flow||e.run!==flow)return;
  if(e.status==='accepted'&&!existsSync(file(flow))){
    mkdirSync(root(),{recursive:true,mode:0o700});
    check(root());
    mkdirSync(dir(flow),{mode:0o700});
  }
  const old=existsSync(file(flow))?read(flow):undefined;
  if(old && (old.owner!==process.pid||old.terminal))return fail('FLOW_CLOSED');
  const steps=Array.isArray(e.checklist)?e.checklist.map(({id,title,status}:Step)=>({id,title,status})):old?.steps??[];
  const code = e.event !== 'receipt' ? undefined
    : e.status === 'failed' ? discoveryCode(e.code) ?? storageCode(e.code)
    : e.status === 'unconfirmed' ? storageCode(e.code) : undefined;
  const state:State={...(code?{code}:{}),flow,owner:process.pid,revision:(old?.revision??0)+1,connector:String(e.connector),
    action:String(e.action),status:String(e.status),steps,
    step:typeof e.step==='string'?e.step:old?.step,
    conversation:uuid(e.conversation)?e.conversation:old?.conversation,
    ...(typeof e.turn==='number'?{turn:e.turn}:{}),
    ...(typeof e.panel==='string'?{panel:e.panel}:{}),
    ...(typeof e.source==='string'?{source:e.source}:{}),
    ...(typeof e.deadline==='number'?{deadline:e.deadline}:{}),
    ...(e.status==='input'&&uuid(e.request)?{request:e.request,field:String(e.field),account:String(e.account),
      ...(e.inputKind==='email'||e.inputKind==='reference'?{inputKind:e.inputKind}:{}),
      ...(typeof e.parent==='string'?{parent:e.parent}:{}),...(typeof e.count==='number'?{count:e.count}:{})}:{}),
    ...(e.event==='receipt'?{terminal:true,...(Array.isArray(e.saved)?{saved:e.saved}:{})}:{})};
  const tmp=file(flow)+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify(state),{flag:'wx',mode:0o600});
  renameSync(tmp,file(flow));
}
function rejection(s:State,r:Row){
  if(s.revision!==Number(r.ifRevision)||s.step!==r.step)return 'STALE_REVISION';
  if(s.status!=='input'||s.terminal||!s.request||!s.field||!s.account||!s.deadline||
    s.request!==r.request||Date.now()>=s.deadline)return 'NOT_A_PUBLIC_REQUEST';
  const good = validPublicInput(s.inputKind, r.value);
  if(r.defer===true?r.value!==undefined:!good)return 'INVALID_PUBLIC_INPUT';
  return undefined;
}

// Bind the optional answer to the pending run+nonce and consume at most once.
// A missing listener, bad message or timeout never approves an operation.
export function publicReply(flow:string,request:string,until:number):Promise<unknown>{
  const path=socket(flow);
  if(Buffer.byteLength(path)>100)return Promise.resolve(undefined);
  return new Promise(done=>{
    const server=createServer(client=>{
      client.setTimeout(1500,()=>client.destroy());
      client.on('error',()=>client.destroy());
      client.once('data',bytes=>{
        const parse=():Row=>{
          try{const x:unknown=JSON.parse(bytes.toString());return row(x)?x:{};}catch{return {}}
        };
        const r=bytes.length<=1024?parse():{};
        const state=read(flow);
        if(!server.listening||rejection(state,r)||r.request!==request||Date.now()>=until){
          client.end('NO');return;
        }
        server.close();
        const candidates=r.defer===true?[]:[{field:state.field,account:state.account,parent:state.parent,value:r.value}];
        client.end('OK');
        done({run:flow,request,candidates});
      });
    });
    const timeout=setTimeout(()=>{if(server.listening)server.close();done(undefined)},Math.max(1,until-Date.now()));
    server.once('close',()=>clearTimeout(timeout));
    server.once('error',()=>{clearTimeout(timeout);done(undefined)});
    server.listen(path);
  });
}
async function submit(flow:string,opts:Reply){
  const state=read(flow);
  const error=rejection(state,opts);
  if(error)return fail(error);
  if(!existsSync(socket(flow)))await delay(40);
  return new Promise<Row>((done,reject)=>{
    const client=createConnection(socket(flow),()=>client.write(JSON.stringify({
      step:opts.step,request:opts.request,ifRevision:opts.ifRevision,value:opts.value,defer:opts.defer})));
    const refused=()=>{client.destroy();reject(Error('EXPIRED_INPUT'))};
    client.setTimeout(2000,refused);
    client.once('error',refused);
    client.once('data',bytes=>{
      if(bytes.toString()!=='OK')return refused();
      client.destroy();
      done({ok:true,flow,status:'submitted',revision:state.revision});
    });
  });
}
const wait=async(flow:string,after:number,deadline:number):Promise<Row>=>{
  const state=visible(read(flow));
  if(state.terminal||state.revision>after||Date.now()>=deadline)return state;
  await delay(200);
  return wait(flow,after,deadline);
};
export function operationArgs(args:readonly string[],plan:string){
  const allowed=['--from','--definition-version','--hash','--map','--alternative','--create-connector','--checkout'];
  const values=args.slice(1);
  const offset=values.findIndex(s=>s.startsWith('-'));
  const flags=values.slice(offset);
  if(!['add','edit'].includes(args[0])||offset<1||(args[0]==='edit'&&offset!==1)||
    values.slice(0,offset).some(s=>!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s))||
    flags.length%2!==0||!flags.every((v,i)=>i%2===0?allowed.includes(v):v.length>0&&!v.startsWith('-'))||
    !['--from','--definition-version','--hash'].every(flag=>flags.filter(f=>f===flag).length===1)||
    !flags.includes('--map'))return fail('INVALID_FLOW_OPERATION');
  return [...args,'--plan',resolve(plan),'--json'];
}
async function start(args:readonly string[],plan:string):Promise<Row>{
  if(process.versions.bun||process.platform==='win32'||
    !supportsDetachedFlow()||continuousId())return fail('CONFIGURED_NODE_REQUIRED');
  const flow=randomUUID();
  const child=fork(resolve(process.argv[1]),operationArgs(args,plan),{
    env:{...process.env,CAPY_CONTINUOUS_ID:flow},execArgv:[],detached:true,
    stdio:['ignore','ignore','ignore','ipc']});
  // Keep's single-use URL is relayed once on the existing JSON handoff
  // channel. It is deliberately unavailable to status, step and wait.
  return new Promise((done,reject)=>{
    child.once('error',()=>reject(Error('FLOW_START_FAILED')));
    child.once('exit',()=>reject(Error('FLOW_START_FAILED')));
    child.once('message',message=>{
      if(!row(message)||message.code!=='CONVERSATION_OPEN'||!row(message.elicitation))
        return reject(Error('INVALID_HANDOFF'));
      console.error(JSON.stringify(message));
      child.disconnect();
      child.unref();
      done(visible(read(flow)));
    });
  });
}
async function output(work:()=>Promise<Row>|Row){
  try{console.log(JSON.stringify(await work()))}
  catch(e){
    const code=e instanceof Error&&/^[A-Z_]+$/.test(e.message)?e.message:'FLOW_FAILED';
    console.log(JSON.stringify({ok:false,code}));
    process.exit(1);
  }
}
export function registerFlowCommands(program:Command){
  const group=program.command('flow').description('Run Add or Edit and follow the same Keep conversation');
  group.command('start <operation...>').requiredOption('--file <plan>','Public ordered {id,title} rows or a full public flow contract')
    .option('--json').description('Use -- add NAME ... --from ID --definition-version N --hash SHA --map FIELD=NAME')
    .action((args:readonly string[],opts:Readonly<{file:string}>)=>output(()=>start(args,opts.file)));
  group.command('status <flow>').option('--json').description('Read the active checklist and latest public event')
    .action((flow:string)=>output(()=>visible(read(flow))));
  group.command('wait <flow>').option('--after <revision>','Return when the revision increases','0')
    .option('--seconds <n>','Bounded wait, at most 60 seconds','20').option('--json')
    .action((flow:string,opts:Readonly<{after:string;seconds:string}>)=>output(()=>{
      if(!/^\d{1,9}$/.test(opts.after)||!/^\d{1,2}$/.test(opts.seconds)||Number(opts.seconds)>60)return fail('INVALID_WAIT');
      return wait(flow,Number(opts.after),Date.now()+Number(opts.seconds)*1000);
    }));
  group.command('step <flow>').description('Suggest an eligible public reference or defer to Keep. No consent or secret answers.')
    .requiredOption('--step <id>').requiredOption('--if-revision <n>').requiredOption('--request <nonce>')
    .option('--value <reference>').option('--defer').option('--json')
    .action((flow:string,opts:Reply)=>output(()=>submit(flow,opts)));
}
