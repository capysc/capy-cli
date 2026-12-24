import { randomUUID, createHash } from 'node:crypto';
import { expect, test, mock } from 'bun:test';
import { chooseTransfer, resolveTransferChoice, transferPlan } from '../../src/commands/portableRetrieval';
import { retrievalSteps } from '../../src/connectors/retrievalEngine';
import { checkedRequest } from '../../src/commands/fromConnector';

const id = '10000000-0000-4000-8000-000000000001';
const alternative = '10000000-0000-4000-8000-000000000002';
const binding = { project: 'project', organization: 'org', owner: 'actor', branch: 'development' };
const resource = 'r' + randomUUID();
const release = { hash: 'a'.repeat(64), spec: { service: 'press', label: 'Print studio', version: 1,
  resources: [{ id: resource, label: resource }], operations: [{ verb: 'discover', resource }] } };
const state = { id: 'flow', userId: 'actor', projectId: 'project', orgId: 'org' };
const configured = (connector_id: string, account_id = 'team') => ({
  revision: 1, configuration: { configuration: 1, revision: 1, connector_id, organization_id: binding.organization,
    resource, account_id, resource_id: 'source', definition: { id: 'press', version: 1, hash: release.hash } },
});
function fixture(mode: 'add'|'edit', value: string, account = 'team', extra = false, stale = false, scoped = false) {
  const send = mock(async (_kind: string, _body: unknown) => undefined);
  const allocate = mock(async () => ({ id: 'created' }));
  const createNew = mock(async (_request: string, before?: () => Promise<void>) => {
    if (before) await before();
    return allocate();
  });
  const input = { id, mode, binding, release, map: ['outbound=OUT'], selection: configured(id),
    verify: async () => configured(id, stale ? 'changed' : 'team'), createNew,
    alternative: extra ? [alternative] : [], verifyCandidate: async (key: string) => configured(key, account) };
  const run = { state: { ...state, purpose: mode, ...(scoped ? { writeRequest: { create: true } } : {}) }, nextNumber: 4, send, update: () => undefined,
    next: async () => ({ kind: 'answer', question: { fingerprint: 'connector-4' },
      answer: { turn: 'connector-4', values: { connector: value } } }) };
  const execute = (before?: () => Promise<void>) => chooseTransfer(input as never, run as never, Date.now() + 5000,
    { mode, binding, id, version: 1, hash: release.hash, fields: [] }, 'standard', before);
  return { send, createNew, execute, allocate };
}

for (const mode of ['add','edit'] as const) {
  test(mode + ' offers creation beside a single suggested connector, with no speculative draft', async () => {
    const f = fixture(mode,id);
    expect((await f.execute()).id).toBe(id);
    expect(f.createNew).not.toHaveBeenCalled();
    expect(f.send.mock.calls[0]![1]).toMatchObject({ turn: { goals: expect.arrayContaining([
      { id: 'connector', name: 'Access Print studio', status: 'pending' },
    ]) } });
    expect(f.send.mock.calls[1]![1]).toMatchObject({ turn: { goal: 'find', elicitation: { fields: [
      { default: id, options: [{ value: id, label: 'Print studio', description: mode === 'edit' ? 'Current connector' : 'Suggested connector' }, { value: 'create-new', label: 'Create a connector' }] },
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
test('access titles use the supplied label consistently', () => {
  const steps = retrievalSteps({ service: 'graphics', label: 'Sketch gallery' }, 'project', 'Save');
  expect(steps[1]).toEqual({ id: 'connector', name: 'Access Sketch gallery' });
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
        service:'press', project:'project', branch:'development',fields:[{field:'outbound',variable:'OUT'}],
        configurations:[{connector_id:id},{connector_id:alternative}]
      }}});
      expect(()=>transferPlan(result,'different')).toThrow('SCOPE_CHANGED');
      expect(()=>transferPlan({...result,map:['other=OUT']},state.id)).toThrow('SCOPE_CHANGED');
      expect(()=>transferPlan({...result,selection:{...result.selection,revision:42}},state.id)).toThrow('SCOPE_CHANGED');
      expect(transferPlan({...result,pickerApproval:undefined},state.id).selected).toBe(false);
    });
  }
}


test.each(['add', 'edit'] as const)('%s returns to the saved picker without closing or approving the draft', async mode => {
  const proposal = { id: 'created', hash: release.hash, bindings: [{ project_id: binding.project }] };
  const reload = mock(async () => { throw Error('The declined draft must not be approved'); });
  const createNew = mock(async () => ({ id: proposal.id, binding, mode, release, map: ['outbound=OUT'], proposal, reload }));
  const input = { id, mode, binding, release, map: ['outbound=OUT'], selection: configured(id),
    verify: async () => configured(id), createNew };
  type Form = Readonly<{ kind: 'question'; id: string; elicitation: { fields: readonly { options: readonly {value: string}[] }[] } }>;
  type Review = Readonly<{ kind: 'connector-version'; id: string; use: { return_to_picker?: true } }>;
  const send = mock(async (_kind: string, _body: { turn: Form | Review }) => undefined);
  const end = mock(async () => { throw Error('The picker must stay open'); });
  const run = {
    state: { ...state, purpose: mode, pending: null },
    get nextNumber() { return send.mock.calls.length + 1; },
    send, end, update: () => undefined,
    next: async () => {
      const turn = send.mock.calls.at(-1)![1].turn;
      const answer = turn.kind === 'connector-version' ? { yes: false } :
        { values: { connector: turn.elicitation.fields[0]?.options.some(option => option.value === 'create-new') ? 'create-new' : id } };
      if (turn.kind === 'connector-version') expect(turn.use.return_to_picker).toBe(true);
      const fingerprint = turn.kind === 'connector-version'
        ? createHash('sha256').update(JSON.stringify([state.id, proposal.id, binding.owner, binding.organization,
          binding.project, binding.branch, mode, release.hash, 1, input.map])).digest('hex')
        : turn.id;
      return { kind: 'answer', question: { fingerprint }, answer: { turn: turn.id, ...answer } };
    },
  };
  const result = await resolveTransferChoice(input as never, run as never, Date.now() + 5000,
    { mode, binding, id, version: 1, hash: release.hash, fields: [] });
  expect(result.id).toBe(id);
  expect(transferPlan(result, state.id).selected).toBe(true);
  expect(createNew).toHaveBeenCalledTimes(1);
  expect(reload).not.toHaveBeenCalled();
  expect(end).not.toHaveBeenCalled();
  const questions = send.mock.calls.map(([, body]) => body.turn).filter((turn): turn is Form => turn.kind === 'question');
  expect(questions).toHaveLength(2);
  expect(questions[1]?.id).not.toBe(questions[0]?.id);
  expect(questions[1]?.elicitation.fields[0]?.options.map(option => option.value)).toEqual([id]);
});

test('a scoped creation choice cannot allocate a draft after Stop or without a live check', async () => {
  const choice = fixture('add', 'create-new', 'team', false, false, true);
  await expect(choice.execute()).rejects.toThrow('SCOPE_CHANGED');
  await expect(choice.execute(async () => { throw Error('CONVERSATION_ENDED'); })).rejects.toThrow('CONVERSATION_ENDED');
  expect(choice.allocate).not.toHaveBeenCalled();
  await choice.execute(async () => undefined);
  expect(choice.allocate).toHaveBeenCalledTimes(1);
});
