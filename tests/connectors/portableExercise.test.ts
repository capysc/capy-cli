import { expect, test } from 'bun:test';
import { digest, parsePinnedRelease, parsePortable } from '../../src/portable/definition';
import { exercise } from '../../src/portable/exercise';
import type { Spec } from '../../src/portable/definition';
import { testData } from '../connectorTestData';

type Discovery = Readonly<{
  definition: Spec;
  request: unknown;
  response: readonly unknown[];
  login: Readonly<{ challenge: string }>;
}>;
const { spec, code, expected, mint, discovery } = testData<Readonly<{
  spec: Spec;
  code: string;
  expected: Readonly<Record<string, string>>;
  mint: Readonly<Record<string, unknown>>;
  discovery: Discovery;
}>>('exercise.json');
const text = JSON.stringify(spec);
const bundle = {
  spec,
  generated: { by: 'agent', spec_sha256: digest(text) },
  implementations: [{ operation: 'read', access: 'api', handler: { kind: 'script', path: 'ops/read.mjs' } }],
};
const release = (source: string) =>
  parsePortable(JSON.stringify({ bundle, scripts: { 'ops/read.mjs': source } }), text);
const good = release(code);
const pair = { operation: 'read', access: 'api' };
const cases = [
  { ...pair, input: { phase: 'request' }, expected: { method: 'GET', ...expected } },
  { ...pair, input: { phase: 'response', response: expected }, expected },
  { ...pair, input: { phase: 'response' }, reject: true },
];

test('offline handlers produce the same report from reviewed bytes without source files', async () => {
  const fetched = parsePinnedRelease(good.artifact, good.hash);
  expect(await exercise(fetched, good.hash, cases)).toEqual(await exercise(good, good.hash, cases));
  expect(() => parsePinnedRelease(good.artifact + ' ', good.hash)).toThrow();
  expect(() => parsePortable(good.artifact, text + ' ')).toThrow();
  await expect(exercise(good, '0'.repeat(64), cases)).rejects.toThrow();
  await expect(exercise(good, good.hash, cases.slice(0, 2))).rejects.toThrow();
});
test('host imports, endless loops, runtime errors and undeclared fields fail closed', async () => {
  const extra = { ...expected, hidden: 'hidden-error' };
  const invalid = [...cases, { ...pair, input: { phase: 'response', response: extra }, expected: extra }];
  await expect(exercise(good, good.hash, invalid)).rejects.toThrow('EXERCISE_FAILED');
  for (const body of [
    "import 'node:fs';" + code,
    'export default () => {for(;;){}}',
    "throw Error('hidden-error');" + code,
  ]) {
    const sample = release(body);
    await expect(exercise(sample, sample.hash, cases)).rejects.toThrow('EXERCISE_FAILED');
  }
});

test('a synthetic expectation cannot authorize a different host', async () => {
  const wrong = release(code.replace(spec.hosts[0], 'elsewhere.invalid'));
  const swapped = [
    { ...cases[0], expected: { method: 'GET', url: 'https://elsewhere.invalid' } },
    ...cases.slice(1),
  ];
  await expect(exercise(wrong, wrong.hash, swapped)).rejects.toThrow('EXERCISE_FAILED');
});

test('mint describes an inert API request and refuses arbitrary request options or methods', async () => {
  const { operationRunner } = await import('../../src/portable/exercise');
  const definition = { ...spec, operations: [{ ...spec.operations[0], verb: 'mint' }] };
  const content = JSON.stringify(definition);
  const parsed = parsePortable(JSON.stringify({
    bundle: { ...bundle, spec: definition, generated: { by: 'agent', spec_sha256: digest(content) } },
    scripts: { 'ops/read.mjs': 'export default ({proposal}) => proposal' },
  }), content);
  const run = await operationRunner(parsed);
  const request = (proposal: unknown) => run('mint', 'api', { phase: 'request', proposal });
  const ok = mint;
  expect(request(ok)).toEqual(ok);
  for (const change of [
    { method: 'GET' }, { url: 'https://untrusted.invalid' }, { headers: {} }, { body: {} },
    { body: { scope: ['all'] } }, { body: { scope: 'bad\nvalue' } },
  ]) expect(() => request({ ...ok, ...change })).toThrow();
});

test('remote tool discovery must demonstrate its login exchange alongside discovery', async () => {
  const { definition, request, response, login } = discovery;
  const sourceText = JSON.stringify(definition);
  const route = { operation: 'discover', access: 'cli' };
  const parsed = parsePortable(JSON.stringify({
    bundle: { spec: definition, generated: { by: 'agent', spec_sha256: digest(sourceText) },
      implementations: [{ ...route, handler: { kind: 'script', path: 'ops/discover.mjs' } }] },
    scripts: { 'ops/discover.mjs': 'export default ({result}) => { if (!result) throw Error(); return result }' },
  }), sourceText);
  const fixture = (phase: string, result: unknown) => ({ ...route, input: { phase, result }, expected: result });
  const examples = [
    fixture('request', request),
    fixture('response', response),
    { ...route, input: { phase: 'response' }, reject: true },
  ];
  await expect(exercise(parsed, parsed.hash, examples)).rejects.toThrow('LOGIN_CASE_REQUIRED');
  for (const challenge of [{ host: definition.hosts[0] }, login.challenge + '?x=1', 'https://wrong.invalid/login']) {
    await expect(exercise(parsed, parsed.hash, [...examples, fixture('login', { ...login, challenge })])).rejects.toThrow();
  }
  expect((await exercise(parsed, parsed.hash, [...examples, fixture('login', login)])).cases).toBe(4);
});

import { approveForTransfer, waitForAccess, waitForGrant } from '../../src/commands/portableRetrieval';
import { FlowDeclined } from '../../src/connectors/resolveFlowConflicts';
import { checkedRequest } from '../../src/commands/fromConnector';
import type { ConversationState } from '../../src/conversation/recovery';

test.each(['add','edit'] as const)('%s can compose a version review without closing the parent', async mode => {
  const service = { ...spec, operations: [{ ...spec.operations[0], verb:'discover', fields:[] }] };
  const specText = JSON.stringify(service);
  const artifact = JSON.stringify({
    bundle: { ...bundle, spec:service, generated:{ by:'agent', spec_sha256:digest(specText) } },
    scripts: { 'ops/read.mjs': code },
  });
  const release = parsePortable(artifact,specText);
  const { hash } = release;
  const id = 'draft';
  const binding = { owner:'user', organization:'org', project:'project', branch:'development' };
  const proposal = { id, revision:1, hash, artifact, specText, bindings:[{project_id:'project',branch:'development'}] };
  const opts = { from:id, definitionVersion:'1', hash, map:['url=APP_URL'], createConnector:'private' };
  expect(checkedRequest(mode,['APP_URL'],opts).createConnector).toBe('private');
  expect(() => checkedRequest(mode,['APP_URL'],{...opts,createConnector:''})).toThrow();
  const selection = { configuration:null, revision:0 };
  const saved = { ...release, selection:()=>selection };
  const input = { id, release, binding, mode, map:opts.map, proposal, verify:async()=>selection, reload:async()=>saved };
  const key = digest(JSON.stringify(['flow',id,binding.owner,binding.organization,binding.project,binding.branch,
    mode,hash,1,opts.map,null]));
  const turn = 'version-' + key.slice(0,24);
  const flow = (yes:boolean, fingerprint=key): Parameters<typeof approveForTransfer>[1] => ({
    state: { id:'flow', purpose:mode, projectId:'project', orgId:'org', userId:'user', pending:null } as ConversationState,
    nextNumber:3,
    send:async (_kind,body) => {
      const value = body as {readonly turn:{readonly kind:string}};
      if (value.turn.kind==='goal') expect(body).toMatchObject({turn:{goal:{id:'definition',status:'started'}}});
      else expect(body).toEqual({v:1,turn:{kind:'connector-version',id:turn,proposal,
        use:{mode,organization:'org',project:'project',branch:'development'}}});
      expect(JSON.stringify(body)).not.toContain('"find"');
      return 3;
    },
    next:async()=>({ kind:'answer', question:{id:turn,n:3,goal:'definition',fingerprint,kind:'confirm',fields:[]},
      answer:{v:1,turn,yes} }),
    update:()=>undefined,
    end:async()=>{throw Error('premature end')},
  });
  const deadline = Date.now()+30000;
  const result = await approveForTransfer(input,flow(true),deadline);
  expect(result.release).toBe(saved);
  expect(result.inlineApproval).toBe(key);
  const scope = {id,binding,hash,version:1,mode,fields:[{field:'url',variable:'APP_URL'}]};
  const unavailable = {
    ...flow(true),
    send:async (_kind:unknown,body:unknown) => {
      const value = body as {readonly turn:{readonly kind:string}};
      if (value.turn.kind==='goal') expect(body).toMatchObject({turn:{goal:{id:'connector'}}});
      else expect(body).toMatchObject({turn:{goal:'connector',elicitation:{approve:'Wait for access',decline:'Cancel'}}});
      return 3;
    },
    next:async ():Promise<never>=>{throw Error('waiting for access decision')},
  };
  await expect(waitForAccess(result,scope,unavailable,deadline)).rejects.toThrow('waiting for access decision');
  for (const changed of [{binding:{...binding,branch:'other'}},{id:'other'},{map:['url=OTHER']},
    {mode:mode==='edit'?'add' as const:'edit' as const}]) {
    await expect(waitForAccess({...result,...changed},scope,unavailable,deadline)).rejects.toThrow('SCOPE_CHANGED');
  }
  await expect(approveForTransfer({...input,proposal:{...proposal,bindings:[{project_id:'elsewhere'}]}},
    flow(true),deadline)).rejects.toThrow('SCOPE_CHANGED');
  const reused = { id, binding, release:saved, mode, map:opts.map, selection, verify:input.verify };
  const existingFlow = {
    ...unavailable,
    send:async (_kind:unknown,body:unknown) => {
      const { turn } = body as {readonly turn:{readonly kind:string}};
      if (turn.kind==='goal') {
        expect(body).toMatchObject({turn:{goal:{id:'find'}}});
        expect(JSON.stringify(body)).not.toContain('Create a connector');
      } else expect(body).toMatchObject({turn:{goal:'find',elicitation:{approve:'Wait for access',decline:'Cancel'}}});
      return 3;
    },
  };
  await expect(waitForAccess(reused,scope,existingFlow,deadline)).rejects.toThrow('waiting for access decision');
  const never = async ():Promise<never>=>{throw Error('unexpected download')};
  await expect(approveForTransfer({...input,reload:never},flow(false),deadline)).rejects.toBeInstanceOf(FlowDeclined);
  await expect(approveForTransfer({...input,reload:never},flow(true,'wrong'),deadline)).rejects.toThrow('APPROVAL_UNAVAILABLE');
  await expect(approveForTransfer({...input,reload:async()=>({...saved,artifact:'wrong'})},flow(true),deadline)).rejects.toThrow('SCOPE_CHANGED');
  await expect(approveForTransfer({...input,binding:{...binding,project:'other'}},flow(true),deadline)).rejects.toThrow('SCOPE_CHANGED');
});

test('waiting for runner access accepts only a real grant and stops on cancellation or expiry', async () => {
  const deadline = Date.now()+30000;
  const blocked = () => false;
  const unexpected = async ():Promise<never> => {throw Error('unexpected wait')};
  await waitForGrant({next:unexpected},deadline,()=>true);
  await expect(waitForGrant({next:unexpected},0,blocked)).rejects.toMatchObject({code:'CONVERSATION_EXPIRED'});
  const ended = async () => ({kind:'ended', outcome:'cancelled'} as const);
  await expect(waitForGrant({next:ended},deadline,blocked)).rejects.toMatchObject({code:'CONVERSATION_ENDED'});
  const changed = async () => ({kind:'hello'} as const);
  await expect(waitForGrant({next:changed},deadline,blocked)).rejects.toThrow('SCOPE_CHANGED');
});
