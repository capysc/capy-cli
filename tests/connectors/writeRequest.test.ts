import { expect, test, mock } from 'bun:test';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { conversationApi, type ConversationApi } from '../../src/conversation/api';
import { openConversation } from '../../src/conversation/engine';
import { memoryRecoveryStore } from '../../src/conversation/recovery';
import { decodeAnswer, decodeHello, encodeBody, type WriteEffect } from '../../src/conversation/protocol';
import * as wire from '../../src/crypto/conversationWire';
import { leasedFlow } from '../../src/portable/leasedFlow';
import { confirm, interactiveFlow } from '../../src/connectors/retrievalEngine';
import { mappings } from '../../src/portable/mappings';
import { checkIssuer, writeRequest } from '../../src/portable/writeRequest';
import { examples } from './fixtures/flowPlans';
import { validateChecklist } from '../../src/portable/flowContract';
import { bindPlan } from '../../src/portable/planSession';
import { executeVersion } from '../../src/commands/connectorVersionCommand';
import { providerExecution, retrievePortable, transfer } from '../../src/commands/portableRetrieval';

const binding = { owner: 'tester', organization: 'org', project: 'project', branch: 'test' };
const inputFor = ({ release, plan, map }: typeof examples[number]) => ({
  scope: { mode: 'add' as const, binding, id: randomUUID(), fields: mappings('add', map),
    hash: release.hash, version: release.spec.version },
  spec: release.spec, plan, access: release.spec.access.map(route => route.id),
  alternatives: [], createNew: false, selection: { revision: 0, configuration: null },
});
const input = inputFor(examples[1]);
const request = writeRequest(input);
const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');

test('unsupported portable operations fail before loading the draft or inspecting the checkout', async () => {
  const inspect = mock(async () => { throw Error('unexpected checkout'); });
  const opts = { hash: request.hash, definitionVersion: '1' };
  const id = request.instances[0];
  await expect(executeVersion(id, opts, 'configure', [], inspect)).rejects.toThrow('UNSUPPORTED_CONFIGURATION');
  await expect(executeVersion(id, { ...opts, plan: 'unused', action: 'rotate' }, 'edit', ['key=KEY'], inspect))
    .rejects.toThrow('UNSUPPORTED_ROTATION');
  await expect(executeVersion(id, opts, 'edit', ['key=KEY'], inspect)).rejects.toThrow('PLAN_REQUIRED');
  await expect(executeVersion(id, opts, 'add', ['key=KEY', 'host=HOST'], inspect)).rejects.toThrow('PLAN_REQUIRED');
  expect(inspect).not.toHaveBeenCalled();
});

test('a planned credential requires precisely its operation, mapped field, route, and scope', () => {
  const op = input.spec.operations.find(op => op.verb === 'mint')!;
  expect(request.issue).toEqual({ operation: op.id, field: op.fields[0], scopes: op.scopes });
  checkIssuer(request, input.spec, op.access[0], op.scopes);
  for (const altered of [{ ...request, action: 'edit' as const }, { ...request, issue: null },
    { ...request, issue: { ...request.issue!, operation: 'other' } }])
    expect(() => checkIssuer(altered, input.spec, op.access[0], op.scopes)).toThrow('SCOPE_CHANGED');
  expect(() => checkIssuer(request, input.spec, 'other', op.scopes)).toThrow('SCOPE_CHANGED');
  expect(() => checkIssuer(request, input.spec, op.access[0], [...op.scopes, 'other'])).toThrow('SCOPE_CHANGED');
  expect(() => writeRequest({ ...input, scope: { ...input.scope, mode: 'edit' },
    plan: { ...input.plan, action: 'edit' } })).toThrow('SCOPE_CHANGED');
  expect(() => writeRequest({ ...input, plan: { ...input.plan, bind: {} } })).toThrow('SCOPE_CHANGED');
  expect(() => writeRequest({ ...input, plan: { ...input.plan, steps: [] } })).toThrow('SCOPE_CHANGED');
  expect(writeRequest(inputFor(examples[0])).configure).toBeFalse();
  expect(writeRequest(inputFor(examples[2])).issue).toBeNull();
  const { selection, ...base } = input;
  expect(writeRequest({ ...base, intentRevision: 4 })).toMatchObject({ draft: true, intentRevision: 4, create: false });
});

test('legacy and scoped hellos are distinct and invalid transport or mismatched echoes fail closed', () => {
  const hello = { v: 1, unlock: 'fresh', protection: 'passphrase', tag: 'tag' };
  expect(decodeHello(encodeBody(hello))).toEqual(hello);
  expect(() => decodeHello(encodeBody({ ...hello, writeDigest: digest }))).toThrow();
  for (const extra of [{}, { writeDigest: 'f'.repeat(64) }, { writeDigest: digest, unlock: 'invalid' }])
    expect(() => decodeHello(encodeBody({ ...hello, ...extra }), digest)).toThrow();
});

test('typed receipts cannot also submit a confirmation or values', () => {
  const receipt = { v: 1, turn: 'id', effect: 'mapping' };
  for (const effect of ['definition', 'configuration', 'issue', 'mapping', 'use', 'save'])
    expect(decodeAnswer(encodeBody({ ...receipt, effect }))).toEqual({ ...receipt, effect });
  for (const extra of [{ yes: true }, { values: {} }, { effect: 'access' }, { effect: 'sync' }])
    expect(() => decodeAnswer(encodeBody({ ...receipt, ...extra }))).toThrow();
});

// Use the real CLI engine, key exchange and leased recovery store. The peer
// sends one authenticated opening followed by exactly one answer or Stop.
async function pair(reply: 'stop' | 'yes' | WriteEffect, unlock: 'fresh' | 'remembered' = 'fresh',
  writeCheck?: ConversationApi['writeCheck'], selected = request) {
  const request = selected;
  const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const id = randomUUID();
  const expires = new Date(Date.now() + 60000).toISOString();
  const local = randomBytes(32);
  const page = wire.newKeyPair();
  const pagePub = wire.b64u(page.publicKey);
  const store = memoryRecoveryStore();
  const userId = binding.owner;
  const transportId = randomUUID();
  const api: ConversationApi = {
    ...conversationApi(async (method, path, body) => {
      expect(method).toBe('POST');
      expect(path).toBe('/flows/conversation');
      expect(body).toEqual({ cli_pub: expect.any(String), purpose: request.action, project_id: binding.project,
        transport_id: transportId, write_digest: digest });
      return { status: 201, data: { id, open_by: expires, ends_at: expires } };
    }),
    writeCheck,
    pageAuth: async () => undefined,
    lease: async () => ({ leaseId: randomUUID(), last: { p2c: 0, c2p: 0 }, pagePub, openBy: expires, endsAt: expires }),
    release: async () => undefined,
    cancel: async () => undefined,
    read: async (_, after) => {
      const pending = store.load(userId, id)?.pending;
      const header = { id, direction: 'p2c' as const, n: after + 1, name: '', ack: pending?.n ?? 0,
        kind: !after ? 'hello' : reply === 'stop' ? 'end' : 'answer' };
      const answer = reply === 'yes' ? { yes: true } : { effect: reply };
      const body = !after ? { v: 1, unlock, protection: 'passphrase', writeDigest: digest,
        tag: wire.b64u(wire.helloTag(auth, ctx, page.publicKey, unlock, 'passphrase')) }
        : reply === 'stop' ? { v: 1, outcome: 'cancelled' } : { v: 1, turn: pending?.id, ...answer };
      const key = after ? keys.p2c : wire.helloKey(page, 'page', ctx, cliPub, page.publicKey);
      return { records: [{ ...header, record: wire.sealRecord(key, header, encodeBody(body)) }], pagePub, state: 'active' };
    },
    post: async (_, record) => {
      const opened = JSON.parse(wire.openRecord(keys.c2p, { id, ...record, direction: 'c2p', name: '' }, record.record).toString());
      if (record.kind === 'cli-hello') expect(opened.writeRequest).toEqual(request);
      else expect(opened.effect).toEqual(store.load(userId, id)?.pending?.effect);
      return 'stored';
    },
  };
  const deps = { store, api, localRoot: () => local };
  const state = await openConversation(deps, { userId, orgId: binding.organization, projectId: binding.project,
    transportId, purpose: request.action, folder: '.', writeRequest: request });
  const cliPub = wire.unb64u(state.cliPub);
  const ctx = { ...state, k: wire.unb64u(state.k) };
  const auth = wire.authKey(local, id, ctx.k);
  const keys = wire.sessionKeys(page, 'page', auth, ctx, cliPub, page.publicKey);
  const lease = leasedFlow(deps, state);
  const { flow, writeCheck: check } = lease;
  expect(await flow.next(Date.now() + 5000)).toEqual({ kind: 'hello' });
  expect(flow.state.unlock).toBe(unlock);
  return { flow: interactiveFlow(flow), check, lease, store };
}

const open = async (...args: Parameters<typeof pair>) => (await pair(...args)).flow;

test('each scoped effect requires a new live write check after the sealed opening', async () => {
  const deadline = Date.now() + 5000;
  const missing = await pair('mapping');
  await expect(missing.check(deadline)).rejects.toThrow('CONVERSATION_REFUSED');
  const checks = mock(async (id: string, body: unknown) => {
    expect(body).toEqual({ write_digest: digest, project_id: binding.project, branch: binding.branch });
    if (checks.mock.calls.length > 1) throw Error('CONVERSATION_ENDED');
  });
  const session = await pair('mapping', 'remembered', checks);
  await expect(session.check(Date.now() - 1)).rejects.toThrow('CONVERSATION_EXPIRED');
  expect(checks).not.toHaveBeenCalled();
  await session.check(deadline);
  await expect(session.check(deadline)).rejects.toThrow('CONVERSATION_ENDED');
  expect(checks.mock.calls.map(([id]) => id)).toEqual([session.flow.state.id, session.flow.state.id]);
});

for (const effect of ['issue', 'mapping'] as const) {
  const check = async (reply: Parameters<typeof open>[0], unlock?: 'fresh' | 'remembered') =>
    confirm(await open(reply, unlock), Date.now() + 5000,
    effect === 'issue' ? { goal: 'refine', action: 'issue' } : 'refine',
    'Check', 'Checked', 'Proceed', request, undefined, undefined, effect);
  test(effect + ' accepts its scoped receipt and refuses a boolean or another receipt', async () => {
    expect(await check(effect)).toBeTrue();
    expect(await check(effect, 'remembered')).toBeTrue();
    await expect(check('yes', 'remembered')).rejects.toThrow('CONVERSATION_REFUSED');
    await expect(check('yes')).rejects.toThrow('CONVERSATION_REFUSED');
    await expect(check('save')).rejects.toThrow('CONVERSATION_REFUSED');
  });
  test(effect + ' stops before an effect when the authenticated page cancels', async () => {
    await expect(check('stop')).rejects.toThrow('CONVERSATION_ENDED');
  });
}
test('a fresh opening cannot answer a provider retry with a use receipt', async () => {
  await expect(confirm(await open('use'), Date.now() + 5000, 'connector',
    'Retry sign-in?', 'Pending', 'Retry', request, undefined, 'access-retry')).rejects.toThrow('CONVERSATION_REFUSED');
});

test('only a 204 from the exact branch write check can satisfy the issuance preflight', async () => {
  const id = randomUUID();
  const input = { write_digest: digest, branch: request.branch, project_id: request.project };
  const check = (status: number) => conversationApi(async (method, path, body) => {
    expect(method).toBe('POST');
    expect(path).toBe('/flows/' + id + '/conversation/write-check');
    expect(body).toEqual(input);
    return { status, data: {} };
  }).writeCheck!(id, input);
  await check(204);
  for (const status of [200, 202, 302, 403, 409, 500]) await expect(check(status)).rejects.toThrow();
});

for (const mode of ['add', 'edit'] as const) {
  const setup = async (check: NonNullable<ConversationApi['writeCheck']>) => {
    const example = examples[0];
    const { release, map } = example;
    const rows = example.plan.steps.filter(step => mode === 'add' || step.id !== 'value-source')
      .map(({ id, title }) => ({ id, title }));
    const result = validateChecklist(rows, release, release.hash, map, mode);
    if (!result.ok) throw Error(result.code);
    const { plan } = result;
    const base = inputFor(example);
    const scope = { ...base.scope, mode };
    const requested = writeRequest({ ...base, plan, scope });
    const { lease, store } = await pair('use', 'remembered', check, requested);
    const contract = bindPlan(lease.flow, plan, () => undefined, async () => undefined);
    await contract.start();
    await contract.panel('connector.select');
    const session = { ...lease, flow: contract.flow, contract };
    const verify = mock(async () => base.selection);
    const approved = { id: scope.id, release, binding, mode, map, contract: plan, selection: base.selection, verify };
    const deadline = Date.parse(lease.flow.state.endsAt);
    return { approved, session, deadline, store, scope };
  };
  test(mode + ' derives access without a prompt and stops if the authenticated opening changes', async () => {
    const permission = mock(async () => undefined);
    const { approved, session, deadline, store, scope } = await setup(permission);
    const state = session.flow.state;
    const chosen = await providerExecution(approved, session, deadline);
    expect(chosen.scope).toEqual(scope);
    expect(chosen.execution.access).toBe(approved.release.spec.access[0].id);
    expect(chosen.execution.expires).toBe(deadline);
    expect(approved.verify).toHaveBeenCalledTimes(1);
    expect(permission).toHaveBeenCalledTimes(1);
    expect(session.flow.state).toEqual(state);
    chosen.execution.check();
    for (const change of [{ pagePub: null }, { transportId: randomUUID() }, { writeRequest: undefined },
      { secretSince: new Date(0).toISOString() }, { endsAt: new Date(0).toISOString() }]) {
      store.save({ ...state, ...change });
      expect(chosen.execution.check).toThrow();
    }
    store.erase(state.userId, state.id);
    expect(chosen.execution.check).toThrow();
  });
  test(mode + ' refuses an unplanned provider even when the sealed request is also absent', async () => {
    const permission = mock(async () => undefined);
    const { approved, session, deadline } = await setup(permission);
    const input = { ...approved, contract: undefined };
    const flow = { ...session.flow, state: { ...session.flow.state, writeRequest: undefined } };
    const missing = { ...session, flow, contract: undefined };
    await expect(providerExecution(input, missing, deadline)).rejects.toThrow('SCOPE_CHANGED');
    await expect(transfer(input, missing, {} as never, deadline)).rejects.toThrow('SCOPE_CHANGED');
    await expect(providerExecution(approved, missing, deadline)).rejects.toThrow('SCOPE_CHANGED');
    const swapped = { ...approved, contract: { ...approved.contract, steps: [] } };
    await expect(providerExecution(swapped, session, deadline)).rejects.toThrow('SCOPE_CHANGED');
    expect(permission).not.toHaveBeenCalled();
    expect(approved.verify).not.toHaveBeenCalled();
    const release = examples[2].release;
    const map = examples[2].map;
    await expect(retrievePortable({ ...input, release, map: map.slice(0, 1) })).rejects.toThrow('PLAN_REQUIRED');
    if (mode === 'add') await expect(retrievePortable({ ...input, release, map })).rejects.toThrow('PLAN_REQUIRED');
    await expect(retrievePortable({ ...input, mode: 'configure', map: [] })).rejects.toThrow('UNSUPPORTED_CONFIGURATION');
  });
  test(mode + ' blocks access on permission denial, stale readback, expiry or substitution', async () => {
    const denied = mock(async () => { throw Error('DENIED'); });
    const { approved, session, deadline } = await setup(denied);
    for (const change of [{ id: randomUUID() }, { map: ['other=NAME'] }, { contract: undefined },
      { binding: { ...binding, branch: 'other' } }, { verify: async () => ({ revision: 2, configuration: null }) }])
      await expect(providerExecution({ ...approved, ...change }, session, deadline)).rejects.toThrow('SCOPE_CHANGED');
    await expect(providerExecution(approved, session, 0)).rejects.toThrow('SCOPE_CHANGED');
    expect(denied).not.toHaveBeenCalled();
    await expect(providerExecution(approved, session, deadline)).rejects.toThrow('DENIED');
    expect(denied).toHaveBeenCalledTimes(1);
  });
}
