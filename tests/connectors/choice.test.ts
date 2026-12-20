import { expect, test, mock } from 'bun:test';
import { chooseTransfer, transferPlan } from '../../src/commands/portableRetrieval';
import { retrievalSteps } from '../../src/connectors/retrievalEngine';
import { checkedRequest } from '../../src/commands/fromConnector';

const id = '10000000-0000-4000-8000-000000000001';
const alternative = '10000000-0000-4000-8000-000000000002';
const binding = { project: 'project', organization: 'org', owner: 'actor', branch: 'development' };
const release = { hash: 'a'.repeat(64), spec: { service: 'resend', label: 'Resend', version: 1,
  resources: [{ id: 'domain', label: 'Domain' }], operations: [{ verb: 'discover', resource: 'domain' }] } };
const state = { id: 'flow', userId: 'actor', projectId: 'project', orgId: 'org' };
const configured = (connector_id: string, account_id = 'team') => ({
  revision: 1, configuration: { configuration: 1, revision: 1, connector_id, organization_id: binding.organization,
    resource: 'domain', account_id, resource_id: 'source', definition: { id: 'resend', version: 1, hash: release.hash } },
});
function fixture(mode: 'add'|'edit', value: string, account = 'team', extra = false, stale = false) {
  const send = mock(async (_kind: string, _body: unknown) => undefined);
  const createNew = mock(async (_request: string) => ({ id: 'created' }));
  const input = { id, mode, binding, release, map: ['outbound=OUT'], selection: configured(id),
    verify: async () => configured(id, stale ? 'changed' : 'team'), createNew,
    alternative: extra ? [alternative] : [], verifyCandidate: async (key: string) => configured(key, account) };
  const run = { state: { ...state, purpose: mode }, nextNumber: 4, send, update: () => undefined,
    next: async () => ({ kind: 'answer', question: { fingerprint: 'connector-4' },
      answer: { turn: 'connector-4', values: { connector: value } } }) };
  const execute = () => chooseTransfer(input as never, run as never, Date.now() + 5000,
    { mode, binding, id, version: 1, hash: release.hash, fields: [] });
  return { send, createNew, execute };
}

for (const mode of ['add','edit'] as const) {
  test(mode + ' offers creation beside a single suggested connector, with no speculative draft', async () => {
    const f = fixture(mode,id);
    expect((await f.execute()).id).toBe(id);
    expect(f.createNew).not.toHaveBeenCalled();
    expect(f.send.mock.calls[0]![1]).toMatchObject({ turn: { goals: expect.arrayContaining([
      { id: 'connector', name: 'Access Resend', status: 'pending' },
    ]) } });
    expect(f.send.mock.calls[1]![1]).toMatchObject({ turn: { goal: 'find', elicitation: { fields: [
      { default: id, options: [{ value: id, label: 'Resend', description: mode === 'edit' ? 'Current connector' : 'Suggested connector' }, { value: 'create-new', label: 'Create a connector' }] },
    ] } } });
  });
  test(mode + ' creates only after the explicit choice, bound to this conversation', async () => {
    const f = fixture(mode,'create-new');
    expect((await f.execute()).id).toBe('created');
    expect(f.createNew).toHaveBeenCalledTimes(1);
    expect(f.createNew).toHaveBeenCalledWith(state.id);
    const stale = fixture(mode,'create-new','team',false,true);
    await expect(stale.execute()).rejects.toThrow('SCOPE_CHANGED');
    expect(stale.createNew).not.toHaveBeenCalled();
  });
  test(mode + ' can switch to an agent-nominated verified alternative only', async () => {
    const other = fixture(mode,alternative,'team',true);
    expect((await other.execute()).id).toBe(alternative);
    expect(other.createNew).not.toHaveBeenCalled();
    await expect(fixture(mode,alternative).execute()).rejects.toThrow();
  });
}
test('Add can choose another configured tenant, Edit preserves the existing source', async () => {
  expect((await fixture('add',alternative,'other',true).execute()).id).toBe(alternative);
  await expect(fixture('edit',alternative,'other',true).execute()).rejects.toThrow();
});
test('access titles use the service identity and preserve other providers’ wording', () => {
  const steps = retrievalSteps({ service: 'supabase', label: 'Supabase' }, 'project', 'Save');
  expect(steps[1]).toEqual({ id: 'connector', name: 'Choose how to access Supabase' });
});

test('alternate IDs must be explicit, distinct and valid', () => {
  const opts = { from:id, hash:release.hash, definitionVersion:'1', map:['outbound=OUT'] };
  expect(checkedRequest('add',['OUT'],{...opts,alternative:[alternative]}).alternative).toEqual([alternative]);
  for (const ids of [[id],['create-new'],[alternative,alternative]])
    expect(() => checkedRequest('add',['OUT'],{...opts,alternative:ids})).toThrow();
});

for (const mode of ['add','edit'] as const) {
  for(const chosen of [id,alternative]){
    test(mode + ' one saved choice proceeds to access, retaining source and write reviews ' + (chosen === id ? 'current' : 'alternative'), async () => {
      const pick = fixture(mode,chosen,'team',true);
      const result = await pick.execute();
      if ('proposal' in result) throw Error('unexpected creation');
      const plan = transferPlan(result, state.id);
      expect(plan.selected).toBe(true);
      expect(plan.completed).toEqual([{id:'find',name:'Choose a connector',status:'succeeded'}]);
      expect(plan.upcoming.map(g=>g.id)).toEqual(['connector','discover','refine','save']);
      expect(pick.send.mock.calls[1]![1]).toMatchObject({turn:{connectorChoices:{
        service:'resend', project:'project', branch:'development',fields:[{field:'outbound',variable:'OUT'}],
        configurations:[{connector_id:id},{connector_id:alternative}]
      }}});
      expect(()=>transferPlan(result,'different')).toThrow('SCOPE_CHANGED');
      expect(()=>transferPlan({...result,map:['other=OUT']},state.id)).toThrow('SCOPE_CHANGED');
      expect(()=>transferPlan({...result,selection:{...result.selection,revision:42}},state.id)).toThrow('SCOPE_CHANGED');
      expect(transferPlan({...result,pickerApproval:undefined},state.id).selected).toBe(false);
    });
  }
}
