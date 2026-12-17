import { test, expect } from 'bun:test';
import { generate, review, execute, type PrivateRuntime } from '../../src/connectors/privatePlan';

const intent = {
  id:'local', version:1, owner:'fixture', organization:'test', project:'sample', branch:'dev',
  source:'isolated', field:'PUBLISHABLE_KEY', variable:'SUPABASE_PUBLISHABLE_KEY',
  service:'supabase', templateRevision:'v1', constraints:{testOnly:true}, preferences:{preferCli:false},
} as const;
const spec = generate(intent);
const checked = review(spec,intent,'test');
const runtime: PrivateRuntime = {
  binding:intent, isolation:'test', decision:async()=>({...checked,status:'approved'}), transfer:async()=>'saved',
};

test('only the exact private version executes', async () => {
  expect(checked.plan.preferences.preferCli).toBe(false);
  expect(await execute(spec,runtime)).toBe('SAVED');
  for (const patch of [{version:2},{templateRevision:'v2'},{constraints:{testOnly:false}},{preferences:{}}]) {
    expect(await execute({...spec,...patch},runtime)).toBe('SPEC_CHANGED');
  }
  for (const status of ['draft','revoked'] as const) {
    expect(await execute(spec,{...runtime,decision:async()=>({...checked,status})})).toBe('APPROVAL_REQUIRED');
  }
});
test('no ambient fallback, arbitrary code, relaxed constraints or cross-user access', async () => {
  for (const patch of [{owner:'another'},{organization:'another'},{project:'another'},{branch:'another'},{field:'SECRET_KEY'},{variable:'OTHER'},{source:'remote'}]) {
    expect(await execute({...spec,...patch},runtime)).toBe('TRANSFER_REFUSED');
  }
  for (const isolation of ['unknown','unrestricted'] as const) {
    expect(()=>review(spec,intent,isolation)).toThrow();
    expect(await execute(spec,{...runtime,isolation})).toBe('TRANSFER_REFUSED');
  }
  expect(()=>generate({...intent, constraints:{testOnly:true,extra:false}} as typeof intent)).toThrow();
  expect(()=>generate({...intent, run:['command']} as typeof intent)).toThrow();
  expect(await execute(spec,{...runtime,transfer:async()=>{throw new Error('private');}})).toBe('TRANSFER_REFUSED');
  expect(await execute(spec,{...runtime,transfer:async()=>'signed_out'})).toBe('SIGN_IN_REQUIRED');
});

test('an approved record cannot supply the missing customer runner', async () => {
  const { transfer, ...serverState } = runtime;
  // Simulate the serialized state available to a backend with an active grant.
  const approved = JSON.parse(JSON.stringify({ ...checked, status: 'approved', transfer }));
  const offline = { ...serverState, decision: async () => approved } as PrivateRuntime;
  expect(await execute(approved.plan, offline)).toBe('TRANSFER_REFUSED');
  for (const field of ['transfer', 'auth', 'fallback', 'providerToken', 'relayUrl']) {
    expect(await execute({ ...spec, [field]: 'server-controlled' }, runtime)).toBe('TRANSFER_REFUSED');
  }
});
