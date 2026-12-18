import { test, expect } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import * as wire from '../../src/crypto/conversationWire';
import { ConversationRun, openConversation } from '../../src/conversation/engine';
import { memoryRecoveryStore } from '../../src/conversation/recovery';
import { encodeBody, decodeDashboardAnswer } from '../../src/conversation/protocol';
import type { ConversationApi } from '../../src/conversation/api';

const name='FIXTURE_TOKEN';
const value='synthetic-only';
const validateDashboardValue = (id:string, field:string, text:string) => id === turn && field === name && text === value;
const turn='input-3';
const body={v:1,turn,values:{[name]:value},entered:{[name]:'typed'}};

test('dashboard accepts only a single validated value for the expected turn and name',()=>{
  expect(decodeDashboardAnswer(encodeBody(body),turn,name,validateDashboardValue)).toMatchObject({values:{[name]:value}});
  for(const patch of [{turn:'other'},{values:{OTHER:value}},{values:{[name]:value,OTHER:value}},
    {values:{[name]:'other-secret'}},{values:{[name]:'masked'}},{from:{}},{recipes:{}},{entered:{[name]:'existing'}}]){
    expect(()=>decodeDashboardAnswer(encodeBody({...body,...patch}),turn,name,validateDashboardValue)).toThrow();
  }
});

async function receive(purpose:'edit'|'add'|'setup',ack=3) {
  const root=randomBytes(32);
  const id=randomUUID();
  const store=memoryRecoveryStore();
  const endsAt=new Date(Date.now()+300000).toISOString();
  const input={userId:'user',orgId:'org',projectId:'project',purpose,transportId:randomUUID(),folder:'/test'};
  const created=await openConversation({store,localRoot:()=>root,api:{
    create:async()=>({id,endsAt,openBy:endsAt}),pageAuth:async()=>undefined,
  } as unknown as ConversationApi},input);
  const page=wire.newKeyPair();
  const k=wire.unb64u(created.k);
  const ctx={...input,id,k};
  const keys=wire.sessionKeys(page,'page',wire.authKey(root,id,k),ctx,wire.unb64u(created.cliPub),page.publicKey);
  const prev=randomBytes(32);
  const header={id,direction:'p2c',n:3,ack,kind:'secret-answer',name:'',prev} as const;
  const record=wire.sealRecord(keys.p2c,header,encodeBody(body));
  const pagePub=wire.b64u(page.publicKey);
  const state={...created,pagePub,receivedHash:wire.b64u(prev),received:2,sent:3,peerAck:1,
    pending:{id:turn,kind:'secret',n:3,fields:[{name}],goal:'save',fingerprint:turn},secretSince:new Date().toISOString()} as const;
  store.save(state);
  const api={
    lease:async()=>({leaseId:randomUUID()}),release:async()=>undefined,cancel:async()=>undefined,
    read:async()=>({state:'active',pagePub,records:[{...header,record}]}),
  } as unknown as ConversationApi;
  const run=await ConversationRun.start({store,validateDashboardValue,localRoot:()=>root,api},state,300);
  try {
    const event=await run.next(Date.now()+5000);
    expect(JSON.stringify(store.load(input.userId,id))).not.toContain(value);
    return event;
  } finally { await run.release(); }
}

test('Keep secret-answer wire payload stays in memory and binds to the project operation and prompt',async()=>{
  for(const mode of ['add','edit'] as const) {
    expect(await receive(mode)).toMatchObject({kind:'answer',secret:true,answer:{turn,values:{[name]:value}}});
  }
  await expect(receive('setup')).rejects.toThrow();
  await expect(receive('edit',2)).rejects.toThrow();
});
