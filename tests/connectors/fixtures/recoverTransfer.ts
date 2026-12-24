// Run as an isolated Bun process. No live session, network, or actual Keep directory.
import { expect, mock } from 'bun:test';
import { ProviderFailure, UnconfirmedIssue } from '../../../src/portable/providerFailure';
import { issuedCredential } from '../../../src/portable/issuedCredential';
import { saveLocalRoot } from '../../../src/config/globalConfig';
import { FlowDeclined } from '../../../src/connectors/resolveFlowConflicts';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const binding = { project: 'project', organization: 'org', owner: 'user', branch: 'development' };
const hash = 'a'.repeat(64);
const id = 'connector';
const release = { hash, spec: { service: 'resend', label: 'Resend', version: 1, id: 'resend',
  fields: [{ field: 'sending', type: 'secret', label: 'Sending key' },{ field:'domain_id', type:'text', label:'Domain' }],
  resources: [{ id: 'domain', label: 'Domain' }], operations: [{ verb: 'discover', resource: 'domain' }] } };
const source = { id: 'domain', label: 'mail.example.test', account_id: 'team' };
const selection = { revision: 1, configuration: { configuration: 1, connector_id: id, organization_id: 'org',
  account_id: source.account_id, resource_id: source.id, resource: 'domain', revision: 1,
  definition: { id: 'resend', version: 1, hash } } };
const write = mock(async () => undefined);
const destination = { orgId: 'org', projectId: 'project', userId: 'user', branch: 'development',
  keep: { variables: {
    RESEND_DOMAIN_ID: [{ branch:'development' }],
    EXISTING_KEY: [{ branch: binding.branch, value_hash: 'a'.repeat(16), connector: {
      provider: 'resend', source: 'sending', account_id: source.id, definition_id: id, definition_hash: hash, definition_version: 1,
    } }],
  }, project_name: 'Quill' }, localPlaintext: {} };
const original0 = await import('../../../src/commands/connectorLocation');
mock.module('../../../src/commands/connectorLocation', () => ({ ...original0, location: async () => ({ binding }) }));
const original1 = await import('../../../src/commands/connectors/shared');
mock.module('../../../src/commands/connectors/shared', () => ({ ...original1, resolveContext: async () => destination, writeImportedAndSync: write }));
const original2 = await import('../../../src/connectors/resolveFlowConflicts');
mock.module('../../../src/connectors/resolveFlowConflicts', () => ({ ...original2, resolveFlowConflicts: async () => false, FlowDeclined }));
const original3 = await import('../../../src/commands/retrieveCommand');
mock.module('../../../src/commands/retrieveCommand', () => ({ ...original3,
  checkedSnapshot: async () => ({}), withFreshSnapshot: async (base: unknown, save: (base: unknown) => unknown) => save(base),
}));
const { transfer, approveForTransfer } = await import('../../../src/commands/portableRetrieval');
type Turn = Readonly<{ kind: string; id: string; goal: string; fresh?: true; elicitation?: Readonly<{ display: string; approve: string }> }>;
type Pending = Readonly<{ pending: Readonly<{ id: string; fingerprint: string }> }>;
async function scenario(stage: 'signin' | 'discover' | 'inspect' | 'issue' | 'team' | 'read' | 'uncertain' | 'replace',
  decline: boolean | 'Create' | 'Replace' = false, fresh = false) {
  const cancel = decline !== false;
  const mode = stage === 'read' || stage === 'replace' ? 'edit' : 'add';
  const mapping = stage === 'read' ? { field: 'domain_id', variable: 'RESEND_DOMAIN_ID' }
    : { field: 'sending', variable: stage === 'replace' ? 'EXISTING_KEY' : 'RESEND_API_KEY' };
  const state = { id: 'one-flow', userId:binding.owner, orgId:binding.organization, projectId:binding.project, purpose: mode, pending: null };
  const send = mock(async (_kind: string, _body: Readonly<{ turn: Turn }>, _update?: (s: typeof state) => Pending) => undefined);
  const turns = () => send.mock.calls.map(c => c[1].turn);
  const end = mock(async () => true);
  const flow = { state, get nextNumber(): number { return send.mock.calls.length + 1; }, send, end,
    update: () => undefined, next: async () => {
      const update = send.mock.calls.at(-1)?.[2];
      if (!update) throw Error('expected pending question');
      const question = update(state).pending;
      const refused = typeof decline === 'string' ? turns().at(-1)?.elicitation?.approve === decline
        : decline && question.id.startsWith('access-retry-') &&
          (stage !== 'uncertain' || turns().filter(t => t.id?.startsWith('access-retry-')).length > 1);
      return { kind: 'answer', question, answer: { turn: question.id, yes: !refused } };
    } };
  const before = write.mock.calls.length;
  const configured = () => !fresh || turns().some(t => t.kind === 'connector-configuration');
  const verify = async () => configured() ? selection : { revision: 0, configuration: null };
  const input = { binding, id, release, mode, map: [mapping.field + '=' + mapping.variable], selection: await verify(), verify };
  const collect = mock(() => [{ ...mapping, value: 'test-only' }]);
  const revoked = mock(async () => undefined);
  const authenticate = mock(async (): Promise<unknown> => {
    const first = authenticate.mock.calls.length === 1;
    if (first && stage === 'signin') throw new ProviderFailure('scope', 'signin');
    return { method: 'api', revoke: revoked, login: async () => true,
      discover: async () => {
        if (first && stage === 'discover') throw new ProviderFailure('permission', 'discover', 403);
        return first && stage === 'team' ? [{ ...source, account_id: 'other' }] : [source];
      },
      inspect: async () => {
        if (first && stage === 'inspect') throw new ProviderFailure('expired', 'inspect', 401);
        return { ready: true };
      },
      prepare: async () => ({ approval: stage === 'read' ? undefined : { scopes: ['sending_access'] }, collect: async () => {
        if (first && stage === 'issue') throw new ProviderFailure('permission', 'issue', 403);
        if (first && stage === 'read') throw new ProviderFailure('permission','read',403);
        if (stage === 'uncertain') throw new UnconfirmedIssue(() => false);
        return collect();
      } }),
    };
  });
  const session = { flow, leased: async (operation: (flow: unknown) => unknown) => operation(flow) };
  const proposal = { id, revision:1, artifact:'fixture', hash, bindings:[{project_id:binding.project}] };
  const prepared = fresh ? await approveForTransfer({ ...input, proposal,
    reload: async () => ({ ...release, artifact:proposal.artifact, selection:()=>input.selection }) } as never,
    flow as never, Date.now()+60000) : input;
  const result = transfer(prepared as never, session as never, { authenticate, check: () => undefined } as never, Date.now()+60000);
  if (cancel) await expect(result).rejects.toBeInstanceOf(FlowDeclined);
  else expect((await result).code).toBe('SAVED');
  expect(write.mock.calls.length-before).toBe(cancel ? 0 : 1);
  expect(end).toHaveBeenCalledTimes(cancel ? 0 : 1);
  expect(JSON.stringify(turns())).not.toContain('test-only');
  const reviews = turns().filter(t => t.kind === 'question' && t.goal === 'refine');
  if (stage === 'replace') {
    const expected = decline === 'Create' ? [['Create', undefined]] : [['Create', undefined], ['Replace', true]];
    expect(reviews.map(t => [t.elicitation?.approve, t.fresh])).toEqual(expected);
    expect(collect).toHaveBeenCalledTimes(cancel ? 0 : 1);
    expect(revoked).toHaveBeenCalledTimes(1);
    return;
  }
  for (const review of reviews) expect(review.fresh).toBe(review.elicitation?.approve === 'Create' ? undefined : true);
  for (const choice of turns().filter(t => t.goal === 'find')) expect(choice.fresh).toBeUndefined();
  expect(authenticate).toHaveBeenCalledTimes(cancel ? 1 : 2);
  expect(revoked).toHaveBeenCalledTimes((cancel ? 1 : 2)-(stage === 'signin' ? 1 : 0));
  expect(turns().filter(t => t.kind === 'connector-configuration')).toHaveLength(fresh ? 1 : 0);
  const questions = turns().filter(t => t.kind === 'question');
  expect(turns().filter(t => t.kind === 'connector-version')).toHaveLength(fresh ? 1 : 0);
  expect(questions.filter(t => t.goal === 'find')).toHaveLength(fresh ? 0 : 1);
  if (fresh) expect(JSON.stringify(turns())).not.toContain('"find"');
  expect(questions.filter(t => t.id.startsWith('access-retry-'))).toHaveLength(stage === 'uncertain' ? 2 : 1);
  expect(questions.filter(t => t.goal === 'refine')).toHaveLength((stage === 'issue' || stage === 'uncertain' ? 2 : 0) + (cancel ? 0 : 2));
}
await scenario('replace');
await scenario('replace', 'Create');
await scenario('replace', 'Replace');
await scenario('read');
await scenario('read', false, true);
await scenario('uncertain', true);
await scenario('discover');
await scenario('signin');
await scenario('team');
await scenario('inspect');
await scenario('issue', false, true);
await scenario('issue', true);
await scenario('discover', true);

// Use only a disposable HOME created by the parent test.
if (!process.env.TEST_HOME || process.env.HOME !== process.env.TEST_HOME ||
    readFileSync(process.env.HOME+'/marker','utf8') !== 'isolated') throw Error('test directory required');
saveLocalRoot('org',randomBytes(32),'user');
const record = (variable: string) => issuedCredential({ id, binding, version: 1, hash, mode: 'add',
  fields: [{ field: 'sending', variable }] }, source, 'sending');
const denied = record('DENIED');
await expect(denied.create(async () => { throw new ProviderFailure('permission','issue',403); })).rejects.toBeInstanceOf(ProviderFailure);
expect(denied.read()).toBeNull();
expect(await denied.create(async () => 'fixture')).toBe('fixture');
for (const status of [500,408,400,undefined]) {
  const pending = record('PENDING_'+status);
  const send = mock(async () => { throw new ProviderFailure('unavailable','issue',status); });
  await expect(pending.create(send)).rejects.toBeInstanceOf(UnconfirmedIssue);
  await expect(pending.create(send)).rejects.toBeInstanceOf(UnconfirmedIssue);
  expect(send).toHaveBeenCalledTimes(1);
}

// Replacements have a separate idempotency record for the saved version.
// The initial key must neither be silently reused nor overwritten.
const replacement = (replaceHash: string | undefined) => issuedCredential({
  id, binding, version: 1, hash, mode: 'edit', fields: [{ field:'sending', variable:'RESEND_API_KEY' }],
}, source, 'sending', replaceHash);
const first = record('RESEND_API_KEY');
await first.create(async () => 'original');
expect(() => replacement(undefined)).toThrow('ISSUANCE_RECONCILIATION_REQUIRED');
const nextKey = mock(async () => 'replacement');
const prior = 'a'.repeat(16);
expect(replacement(prior).read()).toBeNull();
expect(await replacement(prior).create(nextKey)).toBe('replacement');
expect(replacement(prior).read()).toBe('replacement');
await expect(replacement(prior).create(nextKey)).rejects.toThrow('ISSUANCE_RECONCILIATION_REQUIRED');
expect(nextKey).toHaveBeenCalledTimes(1);
expect(first.read()).toBe('original');
const transient = mock(async () => { throw new ProviderFailure('unavailable','issue',500); });
const updated = 'b'.repeat(16);
await expect(replacement(updated).create(transient)).rejects.toBeInstanceOf(UnconfirmedIssue);
await expect(replacement(updated).create(transient)).rejects.toBeInstanceOf(UnconfirmedIssue);
expect(transient).toHaveBeenCalledTimes(1);
