import { mock, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { packDirectory } from '../../../src/portable/package';
import { withAccessRecovery } from '../../../src/portable/recoverAccess';
import { FlowDeclined } from '../../../src/connectors/resolveFlowConflicts';

const directory = process.argv[2];
const release = directory ? packDirectory(directory) : {
  hash: 'a'.repeat(64),
  spec: {
    service: 'example', version: 2, tools: [{ name: 'example', exact: '1' }],
    fields: [{ field: 'secret_key', type: 'secret', exposure: 'server' }],
    access: [{ id: 'pair', method: 'cli', tool: 'example', auth: 'tool_login' },
      { id: 'keys', method: 'browser', auth: 'client_sealed' }, { id: 'verify', method: 'api' }],
    operations: [{ verb: 'discover', access: ['pair'] }, { verb: 'read', access: ['keys'], fields: ['secret_key'] },
      { verb: 'inspect', access: ['verify'] }],
  },
};
const multi = release.spec.version === 3;
const tool = release.spec.tools[0];
const account = 'acct_Example';
const variable = 'SERVER_KEY';
const scope = { id: 'saved', mode: 'add', version: release.spec.version, hash: release.hash, fields: [{ variable, field: 'secret_key' }] };
const challenge = directory ? 'https://access.stripe.com/stripecli/oauth2/device' : 'https://example.invalid/device';
const verify = directory ? 'https://api.stripe.com/v1/account' : 'https://example.invalid/account';
const page = directory ? 'https://dashboard.stripe.com/{account}/test/apikeys' : 'https://example.invalid/{account}/keys';
const prefix = 'rk_test_';
const grant = { scope, access: 'pair', tool: tool.name, version: tool.exact, login: ['login','--non-interactive'],
  discover: ['login','list'], read: ['login','--complete-device'], challenge: { base: challenge },
  device: multi ? { verify, targets: [{ id: 'sandbox', prefix, page, label: 'Sandbox' }] } : { verify, prefix, page } };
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
const runner = await deviceBrowser(release as never, scope as never, grant as never);
const resource = runner.savedSource(multi ? 'sandbox_' + account : account, account, undefined, 'sandbox');
assert(resource);
const correct = prefix + 'SyntheticValue';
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
  else {
    const handoff = await result;
    assert.equal(handoff.values[0].value, correct);
    network.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    const resetSession = mock(() => undefined);
    const accessStep = mock(async () => undefined);
    await assert.rejects(withAccessRecovery({ flow: flow as never, deadline: Date.now()+10000, label: 'Example',
      check: async () => undefined, resetSession, accessStep }, { selection: { revision: 0, configuration: null } }, handoff.recheck));
    assert.equal(resetSession.mock.calls.length + accessStep.mock.calls.length, 0);
  }
  const turns = send.mock.calls.map(([, body]) => body.turn);
  assert.deepEqual(turns.map(t => t.goal), decline ? ['refine', 'refine'] : ['refine', 'refine', 'refine']);
  assert(turns[1].elicitation.display?.includes(detail));
  assert(!/Synthetic|private-provider-data|acct_Other/.test(JSON.stringify(turns)));
  assert.equal(network.mock.calls.length, (status ? 1 : 0) + (decline ? 0 : 2));
  assert(network.mock.calls.every(([url, init]) => url === verify && init?.method === 'GET'));
}
try {
  await scenario(0, prefix);
  await scenario(401, 'rejected');
  await scenario(403, 'denied');
  await scenario(200, 'different account');
  await scenario(429, 'limiting');
  await scenario(503, 'could not finish');
  await scenario(0, prefix, true);
} finally {
  runner.cleanup();
  network.mockRestore();
}
