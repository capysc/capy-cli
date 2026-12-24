// Run as an isolated Bun process. No live session, network, or actual Keep directory.
import { expect, mock } from 'bun:test';
import { ProviderFailure, UnconfirmedIssue } from '../../../src/portable/providerFailure';
import { bindPlan } from '../../../src/portable/planSession';
import { writeRequest } from '../../../src/portable/writeRequest';
import { issuedCredential } from '../../../src/portable/issuedCredential';
import { getGlobalCapyDir, saveLocalRoot } from '../../../src/config/globalConfig';
import { FlowDeclined } from '../../../src/connectors/resolveFlowConflicts';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { recovery } from './recovery';

const binding = { project: 'project', organization: 'org', owner: 'user', branch: 'development' };
const hash = 'a'.repeat(64);
const id = 'connector';
const { spec: base, source, read, mint, approval } = recovery;
const spec = { ...base, operations: [...base.operations,
  { ...base.operations[0], verb: 'mint', id: 'issue', fields: [mint.field], scopes: approval.scopes }] };
const release = { hash, spec };
const selection = { revision: 1, configuration: { configuration: 1, connector_id: id, organization_id: 'org',
  account_id: source.account_id, resource_id: source.id, resource: spec.operations[0].resource, revision: 1,
  definition: { id: spec.id, version: spec.version, hash } } };
const write = mock(async (_ctx: unknown, entries: readonly { readonly varName: string }[]) => {
  if (entries[0].varName === 'UNCERTAIN_WRITE') throw Error('interrupted');
});
const destination = { orgId: 'org', projectId: 'project', userId: 'user', branch: 'development',
  keep: { variables: {
    [read.variable]: [{ branch: binding.branch, value_hash: 'a'.repeat(16), connector: {
      provider: spec.service, source: read.field, account_id: source.id, definition_id: id, definition_hash: hash, definition_version: spec.version,
    } }],
    UNBOUND: [{ branch: binding.branch, value_hash: 'b'.repeat(16) }],
    EXISTING_KEY: [{ branch: binding.branch, value_hash: 'a'.repeat(16), connector: {
      provider: spec.service, source: mint.field, account_id: source.id, definition_id: id, definition_hash: hash, definition_version: spec.version,
    } }],
  }, project_name: 'Workshop' }, localPlaintext: {} };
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
type Turn = Readonly<{ kind: string; id: string; goal: string; goals?: readonly unknown[] }>;
type Pending = Readonly<{ pending: Readonly<{ id: string; fingerprint: string; effect?: string }> }>;
async function scenario(stage: 'signin' | 'cancel' | 'discover' | 'inspect' | 'issue' | 'team' | 'read' | 'uncertain' |
    'replace' | 'edit' | 'unbound' | 'denied' | 'withdrawn' | 'before' | 'reused' | 'interrupted' | 'fresh') {
  const fresh = stage === 'fresh';
  const mode = ['edit', 'read', 'replace', 'unbound'].includes(stage) ? 'edit' : 'add';
  const mapping = stage === 'replace' ? { ...mint, variable: 'EXISTING_KEY' } :
    stage === 'unbound' ? { ...read, variable: 'UNBOUND' } : mode === 'edit' ? read :
    stage === 'interrupted' ? { ...mint, variable: 'UNCERTAIN_WRITE' } : mint;
  const plan = { version: 1, action: mode, connector: spec.id + '@' + spec.version,
    bind: { [mapping.field]: mapping.variable }, steps: [
      { id: 'find', title: 'Choose', panels: ['connector.select', 'connector.review'] },
      { id: 'connector', title: 'Access', panels: ['access.oauth-pkce'] },
      { id: 'discover', title: 'Discover', panels: ['select', 'configuration.confirm'] },
      ...(mode === 'add' ? [{ id: 'issue', title: 'Issue', panels: ['issue.confirm'] }] : []),
      { id: 'refine', title: 'Review', panels: ['mapping.confirm'] },
      { id: 'save', title: 'Save', panels: [] },
    ] } as const;
  const requested = writeRequest({ scope: { id, mode, binding, fields: [mapping], hash, version: spec.version },
    spec: stage === 'replace' ? base : spec, plan, alternatives: [], createNew: false,
    access: [spec.access[0].id], ...(fresh ? { intentRevision: 1 } : { selection }) } as never);
  const state = { id: 'one-flow', userId:binding.owner, orgId:binding.organization, projectId:binding.project,
    purpose: mode, pending: null, pagePub: 'page', unlock: 'remembered', protection: 'passkey', writeRequest: requested };
  const send = mock(async (_kind: string, _body: Readonly<{ turn: Turn; effect?: string }>,
    _update?: (s: typeof state) => Pending) => send.mock.calls.length + 1);
  const turns = () => send.mock.calls.map(c => c[1].turn);
  const end = mock(async () => true);
  const flow = { get state() { return { ...state, sent: send.mock.calls.length + 1,
      goals: turns().findLast(t => t.kind === 'goal')?.goals ?? [] }; },
    get nextNumber(): number { return send.mock.calls.length + 2; }, send, end,
    update: () => undefined, next: async () => {
      const update = send.mock.calls.at(-1)?.[2];
      if (!update) throw Error('expected pending question');
      const question = update({ ...flow.state, sent: flow.state.sent - 1 } as never).pending;
      const answer = question.effect ? { effect: question.effect } :
        question.id.startsWith('source-') ? { values: { source: source.id } } : { yes: stage !== 'cancel' };
      return { kind: 'answer', question, answer: { turn: question.id, ...answer } };
    } };
  const contract = bindPlan(flow as never, plan as never, () => undefined, async () => undefined);
  await contract.start();
  const before = write.mock.calls.length;
  const verify = async () => !fresh || turns().some(t => t.kind === 'connector-configuration')
    ? selection : { revision: 0, configuration: null };
  const input = { binding, id, release, mode, map: [mapping.field + '=' + mapping.variable],
    contract: plan, selection: await verify(), verify };
  const collect = mock(() => [{ ...mapping, value: 'test-only' }]);
  const revoked = mock(async () => undefined);
  const authenticate = mock(async (): Promise<unknown> => {
    const first = authenticate.mock.calls.length === 1;
    if (first && (stage === 'signin' || stage === 'cancel')) throw new ProviderFailure('scope', 'signin');
    return { method: 'api', access: spec.access[0].id, revoke: revoked, login: async () => true,
      discover: async () => {
        if (stage === 'discover') throw new ProviderFailure('permission', 'discover', 403);
        return stage === 'team' ? [{ ...source, account_id: 'other' }] : [source];
      },
      inspect: async () => {
        if (stage === 'inspect') throw new ProviderFailure('expired', 'inspect', 401);
        return { ready: true };
      },
      prepare: async () => ({ approval: stage === 'reused' || stage === 'read' || stage === 'edit' ? undefined : approval,
        collect: async (_approval: unknown, beforeIssue?: () => Promise<void>) => {
          if (stage === 'before') throw Error('PERMISSION_DENIED');
          if (beforeIssue) await beforeIssue();
          if (stage === 'issue') throw new ProviderFailure('permission', 'issue', 403);
          if (stage === 'read') throw new ProviderFailure('permission','read',403);
          if (stage === 'uncertain') throw new UnconfirmedIssue(() => false);
          return collect();
        } }),
    };
  });
  const finalChecks = mock(() => undefined);
  const writeCheck = mock(async () => {
    if (collect.mock.calls.length) finalChecks();
    if (collect.mock.calls.length && (stage === 'denied' || stage === 'reused')) throw Error('PERMISSION_DENIED');
  });
  const session = { flow: contract.flow, contract, writeCheck,
    leased: async (operation: (flow: unknown) => unknown) => operation(flow) };
  const proposal = { id, revision:1, artifact:'fixture', hash, bindings:[{project_id:binding.project}] };
  const prepared = fresh ? await approveForTransfer({ ...input, proposal,
    reload: async () => ({ ...release, artifact:proposal.artifact, selection:()=>input.selection }) } as never,
    contract.flow, Date.now()+60000) : input;
  const check = () => {
    if (stage === 'withdrawn' && finalChecks.mock.calls.length >= 2) throw Error('RUNNER_UNAVAILABLE');
  };
  const result = transfer(prepared as never, session as never, { authenticate, check } as never, Date.now()+60000);
  const success = ['signin', 'edit', 'fresh'].includes(stage);
  if (success) expect((await result).code).toBe('SAVED');
  else if (stage === 'cancel') await expect(result).rejects.toBeInstanceOf(FlowDeclined);
  else if (stage === 'denied' || stage === 'withdrawn') await expect(result).rejects.toThrow('CREDENTIAL_ISSUED_NOT_STORED');
  else if (stage === 'interrupted') await expect(result).rejects.toThrow('CREDENTIAL_ISSUED_STORAGE_UNCONFIRMED');
  else if (stage === 'reused' || stage === 'before') await expect(result).rejects.toThrow('PERMISSION_DENIED');
  else if (stage === 'uncertain') await expect(result).rejects.toBeInstanceOf(UnconfirmedIssue);
  else if (stage === 'replace' || stage === 'unbound') await expect(result).rejects.toThrow('SCOPE_CHANGED');
  else await expect(result).rejects.toBeInstanceOf(ProviderFailure);
  expect(write.mock.calls.length-before).toBe(success || stage === 'interrupted' ? 1 : 0);
  expect(end).toHaveBeenCalledTimes(success ? 1 : 0);
  expect(JSON.stringify(turns())).not.toContain('test-only');
  expect(authenticate).toHaveBeenCalledTimes(stage === 'signin' ? 2 : stage === 'unbound' ? 0 : 1);
  expect(revoked).toHaveBeenCalledTimes(stage === 'cancel' || stage === 'unbound' ? 0 : 1);
  expect(collect).toHaveBeenCalledTimes(success || ['denied', 'withdrawn', 'interrupted', 'reused'].includes(stage) ? 1 : 0);
  expect(turns().filter(t => t.id?.startsWith('access-retry-'))).toHaveLength(['signin','cancel'].includes(stage) ? 1 : 0);
  const effects = send.mock.calls.flatMap(([,body]) => body.effect ? [body.effect] : []);
  if (fresh) expect(effects).toEqual(['definition', 'configuration', 'issue', 'mapping']);
  if (stage === 'edit' || stage === 'reused') expect(effects).toEqual(['use','mapping']);
  if (stage === 'denied') expect(effects).toEqual(['use','issue','mapping']);
}
for (const stage of ['replace', 'unbound', 'edit', 'read', 'uncertain', 'discover', 'signin', 'team',
  'inspect', 'issue', 'cancel', 'before', 'denied', 'withdrawn', 'reused', 'interrupted', 'fresh'] as const) await scenario(stage);

// Use only a disposable HOME created by the parent test.
if (!process.env.TEST_HOME || process.env.HOME !== process.env.TEST_HOME ||
    readFileSync(process.env.HOME+'/marker','utf8') !== 'isolated') throw Error('test directory required');
saveLocalRoot('org',randomBytes(32),'user');
const record = (variable: string) => issuedCredential({ id, binding, version: spec.version, hash, mode: 'add',
  fields: [{ ...mint, variable }] }, source, mint.field);
// Block creation of the local sealed file after a confirmed provider reply.
const disk = record('DISK_FAILURE');
const issued = mock(async () => {
  const dir = getGlobalCapyDir() + '/issued-credentials';
  const intent = readdirSync(dir).find(file => file.endsWith('.requested'));
  if (!intent) throw Error('missing intent');
  mkdirSync(dir + '/' + intent.slice(0, -'.requested'.length));
  return 'fixture';
});
await expect(disk.create(issued)).rejects.toThrow('CREDENTIAL_ISSUED_NOT_STORED');
await expect(disk.create(issued)).rejects.toThrow('ISSUANCE_RECONCILIATION_REQUIRED');
expect(issued).toHaveBeenCalledTimes(1);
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
  id, binding, version: spec.version, hash, mode: 'edit', fields: [mint],
}, source, mint.field, replaceHash);
const first = record(mint.variable);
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
