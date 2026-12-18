import { test, expect } from 'bun:test';
import { lookup } from '../../src/commands/kbCommand';

const revision = 'a'.repeat(64);
const fakeBrain = () => Bun.serve({
  hostname:'127.0.0.1',port:0,
  fetch(req){
    if (!req.headers.get('Authorization')?.startsWith('Bearer ')) return new Response(null,{status:401});
    const path = new URL(req.url).pathname;
    if (path==='/kb/services') return Response.json({revision,services:[{id:'supabase',label:'Supabase'}]});
    if (path==='/kb/targets') return Response.json({revision,targets:[{id:'vercel',label:'Vercel'}]});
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
  } finally {fake.stop(true);}
});
