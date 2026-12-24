import { expect, test } from 'bun:test';
import { request } from 'node:http';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { configuredPair, protectedPair } from '../../src/config/connectorDeployment';
import { sealedLinkOrigin } from '../../src/conversation/sealedLink';
import { privateEntry, selectHandoff } from '../../src/connectors/tailnetHandoff';

const state = {BackendState:'Running',Self:{DNSName:'mac.example.ts.net.',UserID:99},User:{99:{LoginName:'owner@example.invalid'}}};
const chosen = selectHandoff(state,{});
const target = 'https://staging-keep.capy.sc/flow/conversation?f=synthetic#k=private-pin';
test('trusted deployments are exact pairs and handoffs use only the configured Keep', () => {
  expect(sealedLinkOrigin).toBe('https://staging-keep.capy.sc');
  expect(configuredPair('https://staging-api.capy.sc', sealedLinkOrigin)).toBeDefined();
  expect(configuredPair('https://api.capy.sc','https://keep.capy.sc')).toBeDefined();
  expect(protectedPair('https://api.capy.sc','https://keep.capy.sc')).toBeUndefined();
  expect(protectedPair('https://staging-api.capy.sc',sealedLinkOrigin)).toBeDefined();
  for (const origin of ['https://keep.capy.sc','https://staging-keep.capy.sc.evil.test','http://localhost:1234']) {
    expect(configuredPair('https://staging-api.capy.sc', origin)).toBeUndefined();
    expect(configuredPair(origin, sealedLinkOrigin)).toBeUndefined();
    expect(() => privateEntry(target.replace(sealedLinkOrigin,origin),chosen)).toThrow();
  }
});
test('chooses an unused port across background and foreground routes without starting Serve',()=>{
  expect(selectHandoff(state,{
    TCP:{3464:{HTTPS:true}},
    Web:{'mac.example.ts.net:3465':{}},
    Foreground:{a:{TCP:{3466:{HTTPS:true}}}},
    AllowFunnel:{'mac.example.ts.net:3467':true},
  }).port).toBe(3468);
  expect(()=>selectHandoff({...state,Self:{...state.Self,Tags:['tag:managed']}},{})).toThrow();
  expect(()=>selectHandoff({...state,User:{}},{})).toThrow();
  expect(()=>selectHandoff({...state,BackendState:'Stopped'},{})).toThrow();
  expect(()=>privateEntry('https://keep.capy.sc/flow/conversation?f=other#k=private',chosen)).toThrow();
});

test('only a same-origin document POST from the owner releases one protected redirect', async()=>{
  const server=privateEntry(target,chosen);
  server.listen(0,'127.0.0.1');
  try {
    await once(server,'listening');
    const addr=server.address();
    if(!addr || typeof addr==='string') throw new Error('Listener unavailable');
    const headers={ Host:chosen.authority, 'tailscale-user-login':chosen.owner,'x-forwarded-proto':'https' };
    const postHeaders={...headers,origin:'https://'+chosen.authority,'sec-fetch-dest':'document','content-type':'application/x-www-form-urlencoded'};
    const call=(h:Readonly<Record<string,string>>,body?:string)=>new Promise<Readonly<{code?:number;location?:string;html:string}>>((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port:addr.port,path:'/connector',method:body?'POST':'GET',
        headers:body?{...h,'content-length':String(body.length)}:h},async res=>{
        try {
          expect(res.headers['content-security-policy']).toBe(
            "default-src 'none'; frame-ancestors 'none'; form-action 'self' https://staging-keep.capy.sc; base-uri 'none'");
          expect(res.headers['cache-control']).toBe('no-store');
        } catch (error) { reject(error); return; }
        resolve({code:res.statusCode,location:res.headers.location,html:await text(res)});
      });
      req.on('error',reject);
      req.end(body);
    });
    expect((await call({...headers,'tailscale-user-login':'another@example.invalid'})).code).toBe(403);
    expect((await call({...headers,Host:'unrelated.example'})).code).toBe(403);
    const page=await call(headers);
    expect(page.code).toBe(200);
    expect(page.html.includes('private-pin')).toBe(false);
    const nonce=page.html.match(/value="([a-f0-9]{64})"/)?.[1];
    expect(nonce).toHaveLength(64);
    const body='open='+nonce;
    expect((await call({...postHeaders,origin:'https://other.example.invalid'},body)).code).toBe(403);
    expect((await call({...postHeaders,'sec-fetch-dest':'empty'},body)).code).toBe(403);
    expect((await call(postHeaders,'open='+'0'.repeat(64))).code).toBe(403);
    expect(await call(postHeaders,body)).toEqual({code:303,location:target,html:''});
    expect(server.listening).toBe(false);
  } finally {if(server.listening)server.close();}
});
