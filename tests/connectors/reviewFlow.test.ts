import { expect, test, mock } from 'bun:test';
import { runInFlow } from '../../src/connectors/reviewFlow';
import { generate, review } from '../../src/connectors/privatePlan';

const binding = {owner:'fixture',organization:'test',project:'app',branch:'dev',service:'sample',
  source:'sandbox',field:'CLIENT',variable:'APP_CLIENT'} as const;
const spec = generate({...binding,id:'example',version:1,templateRevision:'v1',constraints:{testOnly:true},preferences:{preferCli:false}});
const candidate = review(spec,binding,'test');
const state = {userId:binding.owner,orgId:binding.organization,projectId:binding.project,purpose:'setup',pending:null};

async function scenario(yes: boolean, change: boolean) {
  const completed = mock(() => undefined);
  const flow = {
    state, nextNumber:2, update:()=>undefined,
    send:async(_kind:string,body:{readonly turn:{readonly kind:string;readonly goal?:{readonly status:string};readonly elicitation?:{readonly display:string}}})=>{
      if(body.turn.goal?.status==='succeeded') completed();
      if(body.turn.kind==='question') {
        expect(body.turn.elicitation?.display).toContain('Test only');
        expect(body.turn.elicitation?.display).toContain(candidate.hash);
      }
      return 1;
    },
    next:async()=>({kind:'answer',question:{fingerprint:candidate.hash},answer:{turn:'review-2',yes}}),
    end:async()=>true,
  } as unknown as Parameters<typeof runInFlow>[0];
  const phases = mock((): 'approved'|'draft'=>'approved').mockReturnValueOnce('draft');
  const transfer = mock(async (): Promise<'saved'|'signed_out'>=>'saved').mockResolvedValueOnce('signed_out');
  const result = await runInFlow(flow,{
    load:async()=>{
      const status = phases();
      if (!status) throw new Error('unexpected read');
      return {spec,runtime:{binding,isolation:'test',decision:async()=>({...candidate,status}),transfer}};
    },
    approve:async grant=>grant.hash===candidate.hash,
    authenticate:async()=>!change,
  },Date.now()+10000);
  expect(completed).toHaveBeenCalledTimes(yes ? 1 : 0);
  return result;
}

test('decline, sign-in failure and successful resume stay distinct',async()=>{
  expect((await scenario(false,false)).code).toBe('DECLINED');
  expect((await scenario(true,true)).code).toBe('SIGN_IN_REQUIRED');
  expect((await scenario(true,false)).code).toBe('SAVED');
});

test('a revoked grant, edited plan or lost isolation during login never reaches a second transfer',async()=>{
  const flow = {state,end:async()=>true} as unknown as Parameters<typeof runInFlow>[0];
  for (const change of ['revoked','version','isolation'] as const) {
    const transfer = mock(async ():Promise<'signed_out'>=>'signed_out');
    const resumed = mock(()=>true).mockReturnValueOnce(false).mockReturnValueOnce(false);
    const result = await runInFlow(flow,{
      load:async()=>{
        const after = resumed();
        return {
          spec:after && change==='version' ? {...spec,version:2} : spec,
          runtime:{binding,isolation:after && change==='isolation' ? 'unknown':'test',
            decision:async()=>({...candidate,status:after && change==='revoked' ? 'revoked':'approved'}),transfer},
        };
      },
      approve:async()=>false,authenticate:async()=>true,
    },Date.now()+10000);
    expect(result.code).toBe(change==='revoked'?'APPROVAL_REQUIRED':change==='version'?'SPEC_CHANGED':'TRANSFER_REFUSED');
    expect(transfer).toHaveBeenCalledTimes(1);
  }
});
