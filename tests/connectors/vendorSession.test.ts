import { expect, test } from 'bun:test';
import { challenge, authenticateInFlow } from '../../src/connectors/vendorSession';
import { pairedOrigins } from '../../src/commands/kbCommand';
const session = '00000000-0000-0000-0000-000000000000';
const publicKey = '04'+'0'.repeat(128);
const link = 'https://supabase.com/dashboard/cli/login?session_id='+session+'&token_name=Capy&public_key='+publicKey;
test('the tool relay forwards only the typed challenge', () => {
  expect(challenge('private text '+link+'\nmore')).toEqual({kind:'provider-auth',id:'vendor-login',provider:'supabase',session,publicKey});
  for (const bad of [link+'&x=1',link+' '+link,link.replace('.com','.com.example.org'), link.replace('Capy','other'),link.replace('https','http')]) expect(challenge(bad)).toBeNull();
});
test('sign-in cannot imply stored credentials',async()=>{
  const result = await authenticateInFlow({
    send:async(kind,body)=>{expect(kind).toBe('turn'); expect(body).toEqual({v:1,turn:challenge(link)});return 1;},
    end:async(outcome,summary)=>{expect(outcome).toBe('succeeded');expect(summary).toMatchObject({signedIn:true,stored:false,tested:false,deployed:false});return true;},
  },{inspect:()=>false,login:async send=>{await send(challenge(link)!);return true;}},AbortSignal.timeout(1000));
  expect(result).toEqual({signedIn:true,ended:true});
});
test('Keep origins do not mix service profiles',()=>{
  expect(pairedOrigins('https://api.capy.sc','https://keep.capy.sc',false)).toBe(true);
  expect(pairedOrigins('https://api.capy.sc','http://localhost:3002',true)).toBe(false);
  expect(pairedOrigins('https://example.org','https://keep.capy.sc',false)).toBe(false);
  expect(pairedOrigins('http://localhost:3000','http://localhost:3002',false)).toBe(false);
});
