import { mock, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { createPublicKey, publicEncrypt } from 'node:crypto';
import { packDirectory } from '../../../src/portable/package';
import { FlowDeclined } from '../../../src/connectors/resolveFlowConflicts';
import { sourceRecord } from '../../../src/portable/configuration';

const simple = process.argv[2] === '--entry-only';
const directory = simple ? undefined : process.argv[2];
const release = directory ? packDirectory(directory) : {
  hash: 'a'.repeat(64),
  spec: {
    id: 'example', service: 'example', label: 'Example', version: 2, tools: [{ name: 'example', exact: '1' }],
    resources: [{ id: 'account', label: 'Account' }],
    fields: [{ field: 'secret_key', label: 'Key', type: 'secret', exposure: 'server' }],
    access: [{ id: 'pair', method: 'cli', tool: 'example', auth: 'tool_login' },
      { id: 'keys', method: 'browser', auth: 'client_sealed' }, ...(simple ? [] : [{ id: 'verify', method: 'api' }])],
    operations: [{ verb: 'discover', resource: 'account', access: ['pair'] },
      { verb: 'read', resource: 'account', access: ['keys'], fields: ['secret_key'] },
      ...(simple ? [] : [{ verb: 'inspect', resource: 'account', access: ['verify'] }])],
  },
};
const entryOnly = simple || release.spec.version === 7;
const dual = release.spec.version === 6 || release.spec.version === 7;
const external = release.spec.version === 5 || dual;
const environment = dual && process.argv[4] === 'test' ? 'test' : 'sandbox';
const label = environment === 'test' ? 'Test Mode' : 'Sandbox';
const ambiguous = dual && process.argv[5] === 'both';
const app = release.spec.version === 4 || external;
const multi = release.spec.version === 3 || app;
const tool = release.spec.tools[0];
const account = 'acct_Example';
const variable = 'SERVER_KEY';
const scope = { id: 'saved', mode: 'add', version: release.spec.version, hash: release.hash, fields: [{ variable, field: 'secret_key' }] };
const challenge = directory ? 'https://access.stripe.com/stripecli/oauth2/device' : 'https://example.invalid/device';
const verify = directory ? 'https://api.stripe.com/v1/account' : 'https://example.invalid/account';
const page = directory ? 'https://dashboard.stripe.com/{account}/test/apikeys' : 'https://example.invalid/{account}/keys';
const prefix = 'rk_test_';
const grant = app ? { scope, access: 'pair', tool: tool.name, version: tool.exact, file: process.argv[3],
  login: ['authorize'], discover: ['discover'], read: [], challenge: {base: external
    ? 'https://marketplace.stripe.com/oauth/v2/chnlink_Example/authorize'
    : 'https://marketplace.stripe.com/oauth/v2/authorize'},
  device: ambiguous ? {...(entryOnly ? {} : {verify}), targets:[
    {id:'sandbox',prefix,page,label:'Sandbox',clientId:'ca_sandbox'},
    {id:'test',prefix,page,label:'Test Mode',clientId:'ca_test'},
  ]} : {clientId:'ca_example', ...(entryOnly ? {} : {verify}), targets:[{id:environment,prefix,page,label}]}
} : { scope, access: 'pair', tool: tool.name, version: tool.exact, login: ['login','--non-interactive'],
  discover: ['login','list'], read: ['login','--complete-device'], challenge: { base: challenge },
  device: multi ? { verify, targets: [{ id: 'sandbox', prefix, page, label: 'Sandbox' }] } : { ...(entryOnly ? {} : {verify}), prefix, page } };
const local = await import('../../../src/portable/localTool');
mock.module('../../../src/portable/localTool', () => ({ ...local, localGrant: () => grant }));
if (!directory) mock.module('../../../src/portable/exercise', () => ({
  operationRunner: async () => (verb: string, _route: string, { phase }: {phase: string}) => {
    if (phase === 'login') return { tool: grant.tool, args: grant.login, complete: grant.read, challenge, reply: 'device_code' };
    if (verb === 'discover') return { tool: grant.tool, args: grant.discover };
    if (verb === 'read') return { url: page.replace('{account}',account), prefix, line: { secret_key: 'Example' } };
    return phase === 'request' ? { method: 'GET', url: verify } : { ready: true };
  },
}));
const network = spyOn(globalThis, 'fetch').mockImplementation(async () => { throw Error('offline'); });
const { deviceBrowser } = await import('../../../src/portable/deviceBrowser');
if (external) {
  for (const base of ['https://marketplace.stripe.com/oauth/v2/authorize',
    'https://marketplace.stripe.com/oauth/v2/chnlink_Example/authorize?state=fixed',
    'https://marketplace.stripe.com.example/oauth/v2/chnlink_Example/authorize']) {
    await assert.rejects(deviceBrowser(release as never, scope as never, { ...grant, challenge: {base} } as never));
  }
}
const runner = await deviceBrowser(release as never, scope as never, grant as never);
const resource = runner.savedSource(multi ? environment + '_' + account : account, account, undefined, 'sandbox');
assert(resource);
const correct = entryOnly ? 'synthetic-free-form-input' : prefix + 'SyntheticValue';
const ok = () => Response.json({ object: 'account', id: account });
async function scenario(status: number, detail: string, decline = false) {
  network.mockClear();
  if (status) network.mockResolvedValueOnce(status === 200 ? Response.json({ object: 'account', id: 'acct_Other' }) :
    Response.json({ error: 'private-provider-data' }, { status }));
  if (!decline) network.mockResolvedValueOnce(ok());
  const send = mock(async (_kind: string, _body: { turn: { goal: string; id: string; secret: boolean; elicitation: { display?: string } } }) => 1);
  const flow = { state: { purpose: 'add' }, send, update: () => undefined,
    get nextNumber() { return send.mock.calls.length + 1; },
    next: async () => {
      const turn = send.mock.calls.at(-1)![1].turn;
      const fingerprint = turn.secret ? turn.id : (send.mock.calls.at(-1) as unknown as readonly [string,unknown,Function])[2]({}).pending.fingerprint;
      const value = !status && send.mock.calls.length === 1 ? 'wrongPrefixSynthetic' : correct;
      return { kind: 'answer', secret: turn.secret, question: { fingerprint },
        answer: { turn: turn.id, ...(turn.secret ? { values: { [variable]: value } } : { yes: !decline }) } };
    } };
  const result = runner.guide(flow as never, Date.now()+10000, resource!, async () => undefined);
  if (decline) await assert.rejects(result, FlowDeclined);
  else assert.deepEqual(await result, [{ ...scope.fields[0], value: correct }]);
  const turns = send.mock.calls.map(([, body]) => body.turn);
  assert.deepEqual(turns.map(t => t.goal), decline ? ['refine', 'refine'] : ['refine', 'refine', 'refine']);
  assert(turns[1].elicitation.display?.includes(detail));
  assert(!/Synthetic|private-provider-data|acct_Other/.test(JSON.stringify(turns)));
  assert.equal(network.mock.calls.length, (status ? 1 : 0) + (decline ? 0 : 1));
  assert(network.mock.calls.every(([url, init]) => url === verify && init?.method === 'GET'));
}
// Exercise the real guided transfer through final approval with an isolated destination.
const binding = { organization: 'org', project: 'project', owner: 'user', branch: 'development' };
const destination = { orgId: binding.organization, projectId: binding.project, userId: binding.owner,
  branch: binding.branch, keep: { variables: {}, project_name: 'Example' }, localPlaintext: {} };
const write = mock(async (_context: unknown, entries: readonly Readonly<{varName: string; value: string}>[]) => {
  assert.equal(entries.length, 1);
  assert.equal(entries[0].varName, variable);
  assert(entries[0].value === correct);
});
const location = await import('../../../src/commands/connectorLocation');
mock.module('../../../src/commands/connectorLocation', () => ({ ...location, location: async () => ({ binding }) }));
const shared = await import('../../../src/commands/connectors/shared');
const resolveContext = mock(async () => destination);
mock.module('../../../src/commands/connectors/shared', () => ({ ...shared, resolveContext, writeImportedAndSync: write }));
const conflicts = await import('../../../src/connectors/resolveFlowConflicts');
mock.module('../../../src/connectors/resolveFlowConflicts', () => ({ ...conflicts, resolveFlowConflicts: async () => false }));
const commit = await import('../../../src/sync/commit');
const snapshot = mock(async () => ({ entries: {} }));
mock.module('../../../src/sync/commit', () => ({ ...commit, readSnapshot: snapshot }));
const { transfer } = await import('../../../src/commands/portableRetrieval');
async function approvedTransfer(outcome: 'save' | 'cancel' | 'changed' | 'conflict', install = false) {
  network.mockClear();
  snapshot.mockClear();
  network.mockResolvedValueOnce(ok());
  if (outcome === 'conflict') resolveContext.mockResolvedValueOnce(destination).mockResolvedValueOnce({
    ...destination, keep: { ...destination.keep, variables: { [variable]: [{ branch: binding.branch }] } },
  });
  const selection = { revision: 1, configuration: sourceRecord({ id: scope.id, organization: binding.organization,
    release: release as never }, 1, resource!) };
  const state = { id: 'flow', purpose: 'add', pending: null };
  type Turn = Readonly<{ id: string; kind: string; secret: boolean; protocol?: string; session?: string; environment?: string; clientId?: string; endpoint?: string;
    modulus?: string; elicitation?: { approve?: string } }>;
  type Update = (s: typeof state) => { pending: { fingerprint: string } };
  const send = mock(async (_kind: string, _body: { turn: Turn }, _update?: Update) => undefined);
  const reviewed = () => send.mock.calls.some(([, body]) => body.turn.elicitation?.approve === 'Add');
  const flow = { state, send, update: () => undefined, end: async () => true,
    get nextNumber() { return send.mock.calls.length + 1; },
    next: async () => {
      const [, { turn }, update] = send.mock.calls.at(-1)!;
      if (reviewed()) assert.equal(network.mock.calls.length, entryOnly ? 0 : 1);
      if (turn.kind === 'provider-auth') {
        assert(install && turn.protocol === 'oauth-app' && turn.session && turn.modulus);
        assert.equal(turn.endpoint,grant.challenge.base);
        assert.equal(turn.environment, environment);
        assert.equal(turn.clientId, ambiguous ? 'ca_' + environment : 'ca_example');
        const key = createPublicKey({ key:{ kty:'RSA', n:turn.modulus, e:'AQAB' }, format:'jwk' });
        const sealed = publicEncrypt({key,oaepHash:'sha256',oaepLabel:Buffer.from(turn.session+'/'+turn.id+'/sealed')},
          Buffer.from('ac_example')).toString('base64url');
        return {kind:'answer',secret:false,question:update!(state).pending,answer:{turn:turn.id,values:{sealed}}};
      }
      if (turn.id.startsWith('environment-')) return {kind:'answer', secret:false,question:update!(state).pending,
        answer:{turn:turn.id,values:{environment}}};
      if (turn.id.startsWith('source-')) return {kind:'answer', secret:false,question:update!(state).pending,
        answer:{turn:turn.id,values:{source:resource!.id}}};
      return { kind: 'answer', secret: turn.secret, question: update!(state).pending,
        answer: { turn: turn.id, ...(turn.secret ? { values: { [variable]: correct } } :
          { yes: outcome !== 'cancel' || !reviewed() }) } };
    } };
  const initial = install ? { revision: 0, configuration: null } : selection;
  const installed = () => send.mock.calls.some(([, body]) => body.turn.kind === 'connector-configuration');
  const input = { binding, release, id: scope.id, mode: 'add', map: ['secret_key=' + variable], selection: initial,
    verify: async () => outcome === 'changed' && reviewed() ? { ...selection, revision: 2 } : installed() ? selection : initial };
  const session = { flow, leased: async (operation: (writer: typeof flow) => unknown) => operation(flow) };
  const before = write.mock.calls.length;
  const result = transfer(input as never, session as never, runner, Date.now() + 10000);
  if (outcome === 'save') {
    assert.equal((await result).code, 'SAVED');
    assert.equal(snapshot.mock.calls.length, 2);
  } else await assert.rejects(result, outcome === 'cancel' ? FlowDeclined :
    outcome === 'conflict' ? /VARIABLE_EXISTS/ : /SCOPE_CHANGED/);
  assert(reviewed());
  if (entryOnly) {
    const transcript = JSON.stringify(send.mock.calls);
    assert(transcript.includes('Enter the ' + release.spec.label + ' key'));
    assert(!transcript.includes('verify the ' + release.spec.label + ' key'));
    assert.equal(send.mock.calls.filter(([,body]) => body.turn.secret).length, 1);
    assert(transcript.includes(page.replace('{account}',account)));
  }
  assert.equal(installed(), install);
  if (app) {
    const ids = send.mock.calls.map(([,body]) => body.turn.id ?? "");
    assert(!ids.some(id => id.startsWith('source-')));
    assert.equal(ids.filter(id => id.startsWith('environment-')).length, install && ambiguous ? 1 : 0);
  }
  assert.equal(send.mock.calls.filter(([,body]) => body.turn.kind === 'provider-auth').length, install ? 1 : 0);
  assert(!JSON.stringify(send.mock.calls).includes('ac_example'));
  assert.equal(network.mock.calls.length, entryOnly ? 0 : 1);
  assert.equal(write.mock.calls.length - before, outcome === 'save' ? 1 : 0);
  assert(!JSON.stringify(send.mock.calls).includes(correct));
}
try {
  if (!entryOnly) {
    await scenario(0, prefix);
    await scenario(401, 'rejected');
    await scenario(403, 'denied');
    await scenario(200, 'different account');
    await scenario(429, 'limiting');
    await scenario(503, 'could not finish');
    await scenario(0, prefix, true);
  }
  await approvedTransfer('save');
  await approvedTransfer('cancel');
  await approvedTransfer('changed');
  await approvedTransfer('conflict');
  if (app && process.argv[3]) await approvedTransfer('save',true);
} finally {
  runner.cleanup();
  network.mockRestore();
}
