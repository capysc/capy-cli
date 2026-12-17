import { test, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localConnector, validateSupabase } from '../../src/connectors/localConnector';
import { draftIntent } from '../../src/commands/connectorCommand';
import { matchesDestination } from '../../src/commands/connectorCommand';
import { lookup, verifyTemplate } from '../../src/commands/kbCommand';
import { fixtureBinding as location } from './fixtureBinding';
import { DEV_CLI, withHarness } from '../helpers/pipedHarness';

const revision = 'a'.repeat(64);
const opts = {organization:location.organization,revision,source:'p'.repeat(20),field:'publishable',
  variable:'SUPABASE_PUBLISHABLE_KEY',testOnly:'false',preferCli:'false'};
const id = 'application';
const intent = draftIntent(location,id,opts);
const template = {
  id:'supabase',revision,
  preferences:[{id:'preferCli',kind:'preference',type:'boolean',required:false},
    {id:'testOnly',kind:'constraint',type:'boolean',required:false}],
};
const fakeBrain = () => Bun.serve({
  hostname:'127.0.0.1',port:0,
  fetch(req){
    if (!req.headers.get('Authorization')?.startsWith('Bearer ')) return new Response(null,{status:401});
    const path = new URL(req.url).pathname;
    if (path==='/kb/services') return Response.json({revision,services:[{id:'supabase',label:'Supabase'}]});
    if (path==='/kb/targets') return Response.json({revision,targets:[{id:'vercel',label:'Vercel'}]});
    if (path==='/kb/services/supabase/connector') return Response.json(template);
    if (path==='/kb/services/supabase') return Response.json({revision,id:'supabase',kind:'service',content:'Guide'});
    if (path==='/kb/targets/vercel') return Response.json({revision,id:'vercel',kind:'target',content:'Target'});
    return new Response(null,{status:404});
  },
});

test('Brain API calls the authenticated service and preserves CLI document format',async()=>{
  const fake = fakeBrain();
  const url = fake.url.origin;
  try {
    expect(await lookup(url,'token','')).toEqual({ok:true,revision,ref:'',document:'supabase — Supabase\ntarget/vercel — Vercel'});
    expect(await lookup(url,'token','supabase')).toEqual({ok:true,revision,ref:'supabase',document:'Guide'});
    expect(await lookup(url,'token','target/vercel')).toEqual({ok:true,revision,ref:'target/vercel',document:'Target'});
    expect(await lookup(url,'token','unknown')).toMatchObject({ok:false,code:'KB_MISSING'});
    expect(await lookup(url,'token','../other')).toMatchObject({ok:false,code:'KB_INVALID_REF'});
    expect(await verifyTemplate(url,'token',revision)).toBe(true);
    expect(await verifyTemplate(url,'token','f'.repeat(64))).toBe(false);
  } finally {fake.stop(true);}
});
test('reject mismatches and unsupported constraints, keep explicit false',()=>{
  expect(intent.preferences.preferCli).toBe(false);
  expect(intent.constraints.testOnly).toBe(false);
  expect(()=>draftIntent(location,id,{...opts,organization:'foreign'})).toThrow();
  expect(()=>draftIntent(location,id,{...opts,testOnly:'sometimes'})).toThrow();
  for (const patch of [{version:2},{id:'../secret'},{constraints:{testOnly:true}},{source:'../folder'},{field:'secret'}]) {
    expect(()=>validateSupabase({...intent,...patch})).toThrow();
  }
});
test('a signed draft and durable authorization bind the runner and revoke its isolated session',async()=>{
  await withHarness(async h=>{
    const config={base:h.home,serviceOrigin:h.apiUrl,location,localRoot:randomBytes(32),id};
    const storage=localConnector(config);
    const candidate=storage.save(intent);
    expect(()=>storage.home(candidate)).toThrow();
    expect(()=>storage.save(intent)).toThrow();
    expect(await storage.approve(candidate)).toBe(true);
    const reopened=localConnector(config);
    expect(reopened.approved(candidate)).toBe(true);
    const home=reopened.home(candidate);
    expect(lstatSync(home).mode&0o077).toBe(0);
    writeFileSync(join(home,'session'),'fixture');
    expect(()=>localConnector({...config,localRoot:randomBytes(32)}).current()).toThrow();
    expect(()=>localConnector({...config,location:{...location,branch:'elsewhere'}}).current()).toThrow();
    const grant=join(home,'..','approved');
    writeFileSync(grant,readFileSync(grant,'utf8').replace(candidate.hash,'0'.repeat(64)));
    expect(()=>reopened.approved(candidate)).toThrow();
    reopened.disconnect();
    expect(existsSync(home)).toBe(false);
    expect(storage.approved(candidate)).toBe(false);
    expect(await storage.approve(candidate)).toBe(false);
  });
});
test('compiled CLI drafts, checks and disconnects on a paired disposable profile',async()=>{
  const fake=fakeBrain();
  try {
    await withHarness(async h=>{
      const env={CAPY_GLOBAL_DIR_NAME:'.capy',CAPY_API_URL:fake.url.origin,CAPY_KEEP_ORIGIN:fake.url.origin};
      const run=async (...args:readonly string[])=>{
        const r=await h.run(['connector',...args,'--json'],undefined,DEV_CLI,env);
        return JSON.parse(r.stdout);
      };
      const flags=['--id',id,'--source',opts.source,'--organization',opts.organization,'--field','publishable',
        '--variable',opts.variable,'--revision',revision,'--prefer-cli','false'];
      expect(await run('draft','supabase',...flags,'--test-only')).toMatchObject({code:'TEST_ISOLATION_UNAVAILABLE'});
      expect(await run('draft','supabase',...flags)).toMatchObject({code:'DRAFT_SAVED'});
      expect(await run('check',id)).toMatchObject({status:'draft',plan:{preferences:{preferCli:false}}});
      expect(await run('run',id)).toMatchObject({code:'APPROVAL_REQUIRED'});
      expect(await run('disconnect',id)).toMatchObject({code:'DISCONNECTED'});
      expect(await run('run',id)).toMatchObject({ok:false,code:'DISCONNECTED'});
      expect(h.pushCount()).toBe(0);
    });
  } finally {fake.stop(true);}
},20000);

test('Capy add sink encrypts once, repeats idempotently and never overwrites or logs', async()=>{
  await withHarness(async h=>{
    const sink = join(h.root,'sink.cjs');
    const compiled = join(__dirname,'../../dist/commands/connectorCommand.js');
    writeFileSync(sink,[
      'const {savePublishable} = require('+JSON.stringify(compiled)+');',
      'const plan = JSON.parse(process.argv[2]);',
      "const value = require('fs').readFileSync(0,'utf8');",
      "savePublishable({plan}, value, false, ()=>true).then(code=>console.log(code),()=>process.exit(1));",
    ].join('\n'));
    const key = 'sb_publishable_'+randomBytes(20).toString('hex');
    const alternative = 'sb_publishable_'+randomBytes(20).toString('hex');
    const run=async (value:string, plan=intent)=>{
      const result = await h.run([JSON.stringify(plan)],value,sink);
      expect((result.stdout+result.stderr).includes(value)).toBe(false);
      expect(result.code).toBe(0);
      return result.stdout.trim();
    };
    expect(await run(key,{...intent,branch:'different'})).toBe('refused');
    expect(await run('sb_secret_'+randomBytes(20).toString('hex'))).toBe('refused');
    expect(h.pushCount()).toBe(0);
    expect(await run(key)).toBe('saved');
    expect(await run(key)).toBe('saved');
    expect(await run(alternative)).toBe('refused');
    expect(h.pushCount()).toBe(1);
    expect(h.envValue(opts.variable)===key).toBe(true);
    expect(h.allFiles().some(([,bytes])=>bytes.includes(key))).toBe(false);
    expect(JSON.stringify(h.requests()).includes(key)).toBe(false);
  });
},20000);
test('selection owns a private empty tool home, atomically reserves the id and persists only a selected source',async()=>{
  await withHarness(async h=>{
    const config={base:h.home,serviceOrigin:h.apiUrl,location,localRoot:randomBytes(32),id};
    const storage=localConnector(config);
    const cancelled=await storage.select(async home=>{
      expect(lstatSync(home).mode&0o077).toBe(0);
      expect(lstatSync(join(home,'.supabase')).mode&0o077).toBe(0);
      expect(()=>storage.current()).toThrow();
      expect(()=>localConnector(config).save(intent)).toThrow();
      writeFileSync(join(home,'.supabase','access-token'),'fixture',{mode:0o600});
      return null;
    });
    expect(cancelled).toBeNull();
    expect(()=>storage.current()).toThrow();
    const selected=await storage.select(async home=>{
      expect(existsSync(join(home,'.supabase','access-token'))).toBe(false);
      writeFileSync(join(home,'.supabase','access-token'),'fixture',{mode:0o600});
      return intent;
    });
    if (!selected)throw new Error('no selection');
    expect(storage.current().plan.source).toEqual(intent.source);
    expect(storage.approved(selected)).toBe(false);
    expect(()=>storage.home(selected)).toThrow();
    expect(await storage.approve(selected)).toBe(true);
    const home=storage.home(selected);
    expect(existsSync(join(home,'.supabase','access-token'))).toBe(true);
    storage.disconnect();
    expect(existsSync(home)).toBe(false);
    expect(storage.approved(selected)).toBe(false);
  });
});

test('the signed-in destination must match the paired folder on staging', () => {
  const picked = { ...opts, project:location.project, branch:location.branch };
  expect(matchesDestination(location,picked,true)).toBe(true);
  expect(matchesDestination(location,opts,true)).toBe(false);
  for (const change of [{project:'other'},{branch:'other'},{organization:'other'}]) {
    expect(matchesDestination(location,{...picked,...change},true)).toBe(false);
  }
});
