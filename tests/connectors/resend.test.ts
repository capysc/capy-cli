import { test,expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withHarness } from '../helpers/pipedHarness';
import { fixtureBinding } from './fixtureBinding';
import { decodeDashboardAnswer,encodeBody } from '../../src/conversation/protocol';
import { mapVariables } from '../../src/connectors/connectorManifest';
import { resendManifest,validResendSource } from '../../src/connectors/resendProvider';

test('Resend blocks unverified domains and missing keys, then seals add and source-pinned edit',async()=>{
  await withHarness(async h=>{
    const result=await h.run([h.home,h.project,JSON.stringify(fixtureBinding),'resend'],undefined,
      join(__dirname,'retrievalFixture.cjs'),{CAPY_GLOBAL_DIR_NAME:'.capy',CAPY_API_URL:h.apiUrl,CAPY_KEEP_ORIGIN:h.apiUrl});
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(h.pushCount()).toBe(2);
    expect(h.envValue('RESEND_API_KEY')).toBe('re_synthetic_fixture_key_edit');
    expect(h.envValue('EMAIL_FROM_ADDRESS')).toBe('fixture@mail.example.invalid');
    const text=readFileSync(join(h.project,'.capy','keep.lock'),'utf8');
    const {variables}=JSON.parse(text);
    for (const [name,field] of [['RESEND_API_KEY','sending'],['EMAIL_FROM_ADDRESS','sender']] as const) {
      const entries=variables[name].filter((e:{readonly branch:string})=>e.branch===fixtureBinding.branch);
      expect(entries).toHaveLength(1);
      expect(entries[0].connector).toMatchObject({provider:'resend',source:field,account_id:'mail.example.invalid',mode:'dashboard'});
    }
    for (const fragment of ['re_synthetic_fixture_key_','fixture@']) {
      expect(text+JSON.stringify(h.requests())).not.toContain(fragment);
      expect(h.allFiles().some(([,contents])=>contents.includes(fragment))).toBeFalse();
    }
  });
},30000);

test('only a matching, typed value is accepted for each protected question',()=>{
  const token='re_synthetic_fixture_key_add';
  const email='fixture@mail.example.invalid';
  const key='RESEND_API_KEY';
  const sender='EMAIL_FROM_ADDRESS';
  const decode=(turn:string,name:string,text:string,entered='typed')=>
    decodeDashboardAnswer(encodeBody({v:1,turn,values:{[name]:text},entered:{[name]:entered}}),turn,name);
  expect(decode('resend-sending-3',key,token)).toMatchObject({values:{[key]:token}});
  expect(decode('resend-sender-4',sender,email)).toMatchObject({values:{[sender]:email}});
  for (const [turn,name,value] of [
    ['resend-sender-4',sender,token],['resend-sending-3',key,email],['resend-sending-3',key,'re_masked…'],
    ['publishable-4',key,token],['resend-sending-3',key,'sb_publishable_synthetic_only_here'],
    ['resend-sending-3',sender,token],['resend-sender-4',sender,'Name <'+email+'>'],
    ['resend-sender-4',sender,email+'\nBcc: other@example.invalid'],['unknown-3',key,token],
  ]) expect(()=>decode(turn,name,value)).toThrow();
  expect(()=>decode('resend-sending-3',key,token,'existing')).toThrow();
});

test('refuse invalid domains and browser variables before any secret input',()=>{
  for (const domain of ['https://example.org','a@b.org','a..org','a.org/','a.org:443','-mail.org','x','a'.repeat(64)+'.org'])
    expect(validResendSource(domain)).toBeFalse();
  for (const prefix of ['VUE_APP','VITE','NEXT_PUBLIC','EXPO_PUBLIC','NUXT_PUBLIC','PUBLIC','REACT_APP','GATSBY','STORYBOOK'])
    expect(()=>mapVariables(resendManifest,[prefix+'_RESEND_API_KEY'])).toThrow('INVALID_VARIABLES');
});
