/**
 * CAP-921 increment 3: the CLI end of the Keep conversation, against an in-memory service that frames records the
 * way capy's service does, and a page built from the same wire module Keep mirrors.
 */
import { DISCOVERY_COPY } from '../../src/core/discovery/findings';
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomBytes, randomUUID } from 'crypto';
import * as w from '../../src/crypto/conversationWire';
import { ConversationApiError, type ConversationApi, type StoredRecord } from '../../src/conversation/api';
import { ConversationRun } from '../../src/conversation/engine';
import { encodeBody } from '../../src/conversation/protocol';
import { fileRecoveryStore, memoryRecoveryStore, type ConversationState } from '../../src/conversation/recovery';
import { asTurnElicitation, endSummary, endWithSummary, keepFolder, openSetupConversation, waitSetupConversation, type ConversationSetupDeps } from '../../src/commands/setupConversation';
import type { FolderAnswers, SetupOutcome } from '../../src/commands/setupCommand';
import { setupSummary } from '../../src/core/summary';
import type { Refusal } from '../../src/commands/refusal';
import {
  OutputCapture, CONVERSATION_CUT, CUT, MAX_CONVERSATION_OUTPUT_RECORDS, MAX_PIECE_CHARS, MAX_RUN_OUTPUT_CHARS, pieces, scrubbedOutput, WITHHELD,
} from '../../src/conversation/outputStream';
import { forgetSecretsForTest, rememberSecrets } from '../../src/utils/scrub';
import { forgetHandoff, rememberHandoff } from '../../src/conversation/handoff';
import { outcomeLine } from '../../src/commands/setupConversation';

const USER = 'user_conv_test';
/** CAP-952: the setup summary the CLI builds, which Keep draws at the end. */
const SUMMARY = { project: 'billing', org: 'Acme', branch: 'development', variable_count: 3, services: [{ id: 'stripe', label: 'Stripe', logo: 'stripe', names: ['STRIPE_SECRET_KEY'] }], other: ['LOG_LEVEL', 'TZ'], deployments: [] };

const ORG = 'org_conv_test';
const TRANSPORT = '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';

/** The service as capy's routes frame it: numbering, the hello pin, the lease, deletion after ack. Nothing cryptographic. */
function fakeService(clock: () => number) {
  type Flow = { state: string; openBy: number; endsAt: number; cliPub: string; pagePub: string | null; records: StoredRecord[]; lease: string | null; last: { c2p: number; p2c: number }; pageAuth?: string; handoffTag?: string };
  const flows = new Map<string, Flow>();
  let keepWaiting = false;
  const fail = (code: string, status = 409): never => { throw new ConversationApiError(code, status); };
  const get = (id: string): Flow => flows.get(id) ?? fail('CONVERSATION_NOT_FOUND', 404);
  let postFailures = 0;
  const api: ConversationApi = {
    create: async ({ cliPub }) => {
      const id = randomUUID();
      flows.set(id, { state: 'active', openBy: clock() + 15 * 60_000, endsAt: clock() + 60 * 60_000, cliPub, pagePub: null, records: [], lease: null, last: { c2p: 0, p2c: 0 } });
      return { id, openBy: new Date(clock() + 15 * 60_000).toISOString(), endsAt: new Date(clock() + 60 * 60_000).toISOString() };
    },
    pageAuth: async (id, pageAuth) => { const f = get(id); if (f.pageAuth && f.pageAuth !== pageAuth) fail('CONVERSATION_PAGE_KEY_PINNED'); f.pageAuth = pageAuth; },
    // CAP-983: the pairing tab is waiting when `keepWaiting` says so.
    handoff: async (id, tag) => { const f = get(id); if (!f.pageAuth) fail('CONVERSATION_PAGE_KEY_PINNED'); f.handoffTag = tag; return { opensInKeep: keepWaiting }; },
    info: async (id) => { const f = get(id); return { state: f.state, transportId: TRANSPORT, pagePub: f.pagePub, last: f.last }; },
    lease: async (id) => {
      const f = get(id);
      if (f.state !== 'active') fail('CONVERSATION_ENDED');
      if (f.lease !== null) fail('CONVERSATION_LEASE_INVALID');
      f.lease = randomUUID();
      return { leaseId: f.lease, pagePub: f.pagePub, last: f.last, openBy: new Date(f.openBy).toISOString(), endsAt: new Date(f.endsAt).toISOString() };
    },
    release: async (id, leaseId) => { const f = get(id); if (f.lease === leaseId) f.lease = null; },
    cancel: async (id) => { const f = get(id); if (f.state === 'active') f.state = 'cancelled'; f.records = []; },
    post: async (id, record, leaseId) => {
      if (postFailures > 0) { postFailures -= 1; throw new Error('network'); }
      const f = get(id);
      if (f.lease !== leaseId) fail('CONVERSATION_LEASE_INVALID');
      const stored = f.records.find((r) => r.direction === 'c2p' && r.n === record.n);
      if (stored) return stored.record === record.record ? 'stored' : fail('CONVERSATION_RECORD_CONFLICT');
      if (f.state !== 'active') fail('CONVERSATION_ENDED');
      if (record.n !== f.last.c2p + 1 || record.ack > f.last.p2c) fail('CONVERSATION_OUT_OF_ORDER');
      f.records.push({ direction: 'c2p', name: '', ...record });
      f.last.c2p = record.n;
      if (record.ack > 0) f.records = f.records.filter((r) => !(r.direction === 'p2c' && r.n > 1 && r.n <= record.ack));
      if (record.kind === 'end') { f.state = 'done'; return 'ended'; }
      return 'stored';
    },
    read: async (id, after) => {
      const f = get(id);
      const state = f.state === 'active' && clock() >= f.endsAt ? 'expired' : f.state;
      return { state, pagePub: f.pagePub, records: state === 'active' || state === 'done' ? f.records.filter((r) => r.direction === 'p2c' && r.n > after) : [] };
    },
  };
  const page = (id: string, record: Omit<StoredRecord, 'direction' | 'name'>, pagePub?: string): void => {
    const f = get(id);
    if (record.n !== f.last.p2c + 1) fail('CONVERSATION_OUT_OF_ORDER');
    if (record.n === 1) f.pagePub = pagePub!;
    f.records.push({ direction: 'p2c', name: '', ...record });
    f.last.p2c = record.n;
    if (record.kind === 'end') f.state = 'done';
  };
  const c2p = (id: string, after: number): StoredRecord[] => get(id).records.filter((r) => r.direction === 'c2p' && r.n > after);
  return { api, flows, page, c2p, failPosts: (n: number) => { postFailures = n; }, tabWaiting: (on: boolean) => { keepWaiting = on; } };
}

/** Keep's page: it holds K_local through the unlocked Transport, and the pin from the link's fragment. */
function fakePage(state: ConversationState, kLocal: Buffer, service: ReturnType<typeof fakeService>) {
  const own = w.newKeyPair();
  const k = w.unb64u(state.k);
  const ctx: w.ConversationContext = { id: state.id, k, userId: USER, orgId: ORG, projectId: '', purpose: 'setup', transportId: TRANSPORT };
  const cliPub = w.unb64u(state.cliPub);
  const kAuth = w.authKey(kLocal, state.id, k);
  let sent = 0;
  let seen = 0;
  /** The page's own records by number: a CLI record acknowledging one binds its hash. */
  const mine = new Map<number, string>();
  const keys = () => w.sessionKeys(own, 'page', kAuth, ctx, cliPub, own.publicKey);
  return {
    hello: (tagKey: Buffer = kAuth) => {
      const tag = w.helloTag(tagKey, ctx, own.publicKey, 'remembered', 'passkey');
      const record = w.sealRecord(w.helloKey(own, 'page', ctx, cliPub, own.publicKey), { id: state.id, direction: 'p2c', n: 1, ack: 0, kind: 'hello', name: '' },
        encodeBody({ v: 1, unlock: 'remembered', protection: 'passkey', tag: w.b64u(tag) }));
      service.page(state.id, { n: 1, ack: 0, kind: 'hello', record }, w.b64u(own.publicKey));
      sent = 1;
    },
    /** What the CLI sent, opened and checked: the cli-hello's tag must verify. */
    read: () => service.c2p(state.id, seen).map((r) => {
      const acked = r.ack >= 2 ? { acked: w.ackedHash(mine.get(r.ack)!) } : {};
      const body = JSON.parse(w.openRecord(keys().c2p, { id: state.id, direction: 'c2p', n: r.n, ack: r.ack, kind: r.kind, name: '', ...acked }, r.record).toString('utf8'));
      if (r.kind === 'cli-hello') expect(w.tagsEqual(w.unb64u(body.tag), w.cliTag(kAuth, ctx, cliPub, own.publicKey))).toBe(true);
      seen = r.n;
      return { n: r.n, ack: r.ack, kind: r.kind, body };
    }),
    send: (kind: string, body: unknown, ack = seen) => {
      sent += 1;
      const prev = sent >= 3 ? { prev: w.ackedHash(mine.get(sent - 1)!) } : {};
      const record = w.sealRecord(keys().p2c, { id: state.id, direction: 'p2c', n: sent, ack, kind, name: '', ...prev }, encodeBody(body));
      mine.set(sent, record);
      service.page(state.id, { n: sent, ack, kind, record });
    },
  };
}

const folderForm: Refusal = {
  code: 'INIT_INPUT_REQUIRED', message: 'questions left', exitCode: 3,
  extra: { elicitation: { kind: 'form', question: 'Which folder contains your project?', details: { folder: { here: '/repo', subfolders: ['api'] } }, display: '| Running in | /repo |',
    fields: [{ name: 'folder', type: 'string', pattern: '^.+$', options: [{ value: '.', label: 'This folder' }, { value: 'api', label: 'api/' }], other: true }],
    answer: { rerun: 'capy setup --folder <folder> --json' } } },
};
const projectForm: Refusal = {
  code: 'INIT_INPUT_REQUIRED', message: 'questions left', exitCode: 3,
  extra: { elicitation: { kind: 'form', question: 'Which project?', details: {}, display: '| Folder | api |',
    fields: [{ name: 'project', type: 'string', pattern: '^.+$', options: [{ value: 'new', label: 'New project' }] }, { name: 'name', type: 'string', pattern: '^[a-z-]+$', default: 'api' }],
    answer: { rerun: 'capy setup --project <project> --name <name> --json' } } },
};

/** Setup as the conversation drives it: the folder, then the project, then done. */
const scriptedSetup = (calls: FolderAnswers[]) => async (answers: FolderAnswers): Promise<SetupOutcome> => {
  calls.push(answers);
  if (answers.folder === undefined) return { kind: 'refusal', refusal: folderForm };
  if (answers.project === undefined) return { kind: 'refusal', refusal: projectForm };
  return { kind: 'done', result: { ok: true, setup: 'complete', org: { id: ORG }, project: { id: 'prj_1', name: answers.name }, branch: { name: 'development' }, summary: SUMMARY } };
};

let now = Date.parse('2026-11-29T06:00:00Z');
const clock = () => now;
let service: ReturnType<typeof fakeService>;
let kLocal: Buffer;
let store: ReturnType<typeof memoryRecoveryStore>;
let calls: FolderAnswers[];
let deps: ConversationSetupDeps;

beforeEach(() => {
  now = Date.parse('2026-11-29T06:00:00Z');
  service = fakeService(clock);
  kLocal = randomBytes(32);
  store = memoryRecoveryStore();
  calls = [];
  deps = {
    engine: { api: service.api, store, localRoot: () => kLocal, now: clock, sleep: async (ms) => { now += Math.max(ms, 1); } },
    identity: async () => ({ userId: USER, orgId: ORG, transportId: TRANSPORT }),
    setup: scriptedSetup(calls),
    keepOrigin: 'https://keep.example',
    folder: '/repo',
    now: clock,
  };
});

const open = async (): Promise<ConversationState> => {
  const outcome = await openSetupConversation(folderForm, deps, {});
  expect(outcome.kind).toBe('refusal');
  if (outcome.kind !== 'refusal') throw new Error('expected the link');
  expect(outcome.refusal.code).toBe('CONVERSATION_OPEN');
  return store.list(USER)[0]!;
};
// The fake read never blocks: the engine's idle sleep moves the clock, so a wait ends at its deadline.
const wait = (extra: Partial<Parameters<typeof waitSetupConversation>[0]> = {}) => waitSetupConversation({ answers: {}, waitSeconds: 1, ...extra }, deps);
const codeOf = (outcome: SetupOutcome): string => (outcome.kind === 'refusal' ? outcome.refusal.code : String((outcome.result.conversation as { code?: string } | undefined)?.code ?? 'done'));

describe('capy setup through the Keep conversation', () => {
  test('setup opens a conversation where it would ask in chat, and the link pins the CLI key in its fragment', async () => {
    const outcome = await openSetupConversation(folderForm, deps, {});
    if (outcome.kind !== 'refusal') throw new Error('expected the link');
    const { elicitation, flow_id: id, goals } = outcome.refusal.extra as { elicitation: { url: string; fingerprint: string; answer: { wait: string } }; flow_id: string; goals: { id: string; status: string }[] };
    const state = store.load(USER, id)!;
    expect(elicitation.url).toBe(`https://keep.example/flow/conversation?f=${id}#k=${state.k}`);
    expect(w.b64u(w.pinFor(id, w.unb64u(state.cliPub)))).toBe(state.k);
    expect(elicitation.fingerprint).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(elicitation.answer.wait).toBe(`capy setup --wait --folder /repo --flow ${id} --json`);
    expect(goals[0]).toMatchObject({ id: 'folder', status: 'pending' });
    expect(JSON.stringify(outcome)).not.toContain(state.cliPrivate);
  });

  test('a step answered as a flag before Keep opens is done in the goals, and the preview lists the steps Keep asks (run 19)', async () => {
    const outcome = await openSetupConversation(projectForm, deps, { folder: 'api' });
    if (outcome.kind !== 'refusal') throw new Error('expected the link');
    const { goals, preview } = outcome.refusal.extra as { goals: { id: string; status: string }[]; preview: { steps: string[] } };
    expect(goals.map((g) => `${g.id}:${g.status}`)).toEqual(['folder:succeeded', 'discover:pending', 'setup:pending', 'summary:pending']);
    expect(preview.steps).toEqual(['Choose the folder', 'Discover', 'Set up', 'Summary']);
  });

  test('a typed --encrypt-env never shows the folder as set up before setup runs', async () => {
    const outcome = await openSetupConversation(folderForm, deps, { encrypt: 'yes' } as FolderAnswers);
    if (outcome.kind !== 'refusal') throw new Error('expected the link');
    const { goals } = outcome.refusal.extra as { goals: { id: string; status: string }[] };
    expect(goals.find((g) => g.id === 'setup')?.status).toBe('pending');
    expect(goals.find((g) => g.id === 'summary')?.status).toBe('pending');
  });

  test('a folder chosen in Keep is where setup runs; one that is not there is said in Keep and asked again', async () => {
    const entered: string[] = [];
    deps = { ...deps, inFolder: async (path, step) => { if (path !== 'api') return null; entered.push(path); return step(); } };
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    const question = page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn;
    page.send('answer', { v: 1, turn: question.id, values: { folder: 'nope' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    // The next wait finds no such folder: Keep is told, and the same question comes again.
    await wait();
    const after = page.read();
    expect(after.some((r) => r.body.turn?.kind === 'note' && /nope is not a folder in \/repo/.test(r.body.turn.text))).toBe(true);
    const again = after.filter((r) => r.body.turn?.kind === 'question');
    expect(again).toHaveLength(1);
    expect(store.load(USER, state.id)!.answers).not.toHaveProperty('folder');
    page.send('answer', { v: 1, turn: again[0]!.body.turn.id, values: { folder: 'api' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    await wait();
    expect(entered).toEqual(['api']);
  });

  test('the agent\'s title and description are kept with the conversation and sent sealed in the cli-hello', async () => {
    await openSetupConversation(folderForm, deps, {}, { title: 'Set up billing\u202e', description: 'Import the .env and look for services. See https://evil.example' });
    const state = store.list(USER)[0]!;
    // Agent text is cleaned like a note: no controls, and text with a link is left out.
    expect(state.about).toEqual({ title: 'Set up billing' });
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    expect(page.read()[0]).toMatchObject({ kind: 'cli-hello', body: { about: { title: 'Set up billing' } } });
  });

  test('a folder typed in chat is the one the run entered: it is kept as this folder, never as a path inside it', async () => {
    await openSetupConversation(projectForm, deps, { folder: 'api' });
    expect(store.list(USER)[0]!.answers).toMatchObject({ folder: '.' });
  });

  test('a stop that is not a question is handed back as it is; a machine that cannot hold a conversation says why and asks nothing', async () => {
    const other: Refusal = { code: 'PROJECT_AMBIGUOUS', message: 'x', exitCode: 3 };
    expect(await openSetupConversation(other, deps, {})).toEqual({ kind: 'refusal', refusal: other });
    deps = { ...deps, identity: async () => null, unavailableReason: () => 'no_transport_record' };
    const outcome = await openSetupConversation(folderForm, deps, {});
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    // Setup asks only in Keep: the reason and what to run, never the folder question to ask in chat.
    expect(outcome.refusal.code).toBe('CONVERSATION_UNAVAILABLE');
    expect(outcome.refusal.exitCode).toBe(1);
    expect(outcome.refusal.message).toContain('which Transport');
    expect(outcome.refusal.message).toContain('Never ask them in chat');
    expect(outcome.refusal.extra).toEqual({ conversation_unavailable: { reason: 'no_transport_record', asked_as: folderForm.code } });
    expect(store.files.size).toBe(0);
  });

  test('Discover shows its card and asks how to proceed; Choose another folder goes back, Setup Capy in Folder goes on', async () => {
    const card = { folder: 'api', repo: null, services: [{ id: 'stripe', label: 'Stripe', names: ['STRIPE_SECRET_KEY'] }], deployments: [{ id: 'cloudflare', label: 'Cloudflare' }] };
    const scanned: string[] = [];
    deps = { ...deps, discover: async () => { scanned.push('scan'); return card; }, inFolder: async (_path, step) => step() };
    const state = await open();
    await wait();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    const folderQ = page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn;
    page.send('answer', { v: 1, turn: folderQ.id, values: { folder: 'api' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    await wait();
    // The goal with its working line, the card, then the two actions: nothing set up yet.
    const turns = page.read().map((r) => r.body.turn).filter((t) => t !== undefined);
    const discover = turns.filter((t) => t.kind === 'goal' && t.goal.id === 'discover').at(-1)!;
    expect(discover.goal).toMatchObject({ status: 'started', working: DISCOVERY_COPY.working });
    expect(turns.find((t) => t.kind === 'discovery')).toMatchObject({ goal: 'discover', discovery: card });
    const confirm = turns.filter((t) => t.kind === 'question').at(-1)!;
    expect(confirm.elicitation).toEqual({ kind: 'confirm', question: 'How would you like to proceed?', details: {}, approve: 'Setup Capy in Folder', decline: 'Choose another folder' });
    expect(calls.every((c) => c.manageAnswer === undefined)).toBe(true);
    const before = calls.length;

    // Choose another folder: the folder is cleared and asked again; nothing ran with a yes.
    page.send('answer', { v: 1, turn: confirm.id, yes: false });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    await wait();
    expect(store.load(USER, state.id)!.answers).not.toHaveProperty('folder');
    expect(store.load(USER, state.id)!.answers).not.toHaveProperty('manage');
    const again = page.read().map((r) => r.body.turn).filter((t) => t?.kind === 'question').at(-1)!;
    expect(again.elicitation.question).toBe('Which folder contains your project?');

    // Setup Capy in Folder: the setup step runs with the yes.
    page.send('answer', { v: 1, turn: again.id, values: { folder: 'api' } });
    await wait();
    await wait();
    const confirmAgain = page.read().map((r) => r.body.turn).filter((t) => t?.kind === 'question').at(-1)!;
    expect(confirmAgain.elicitation.kind).toBe('confirm');
    page.send('answer', { v: 1, turn: confirmAgain.id, yes: true });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    await wait();
    expect(calls.slice(before).some((c) => c.manageAnswer === 'yes' && c.folder === 'api')).toBe(true);
    expect(scanned.length).toBeGreaterThanOrEqual(2);
  });

  test('the whole setup: hello checked, questions in Keep, answers become the flags, the summary ends it and the key is erased', async () => {
    const state = await open();
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
    const page = fakePage(state, kLocal, service);
    page.hello();

    const first = await wait();
    expect(codeOf(first)).toBe('CONVERSATION_WAITING');
    const seen = page.read();
    expect(seen.map((r) => [r.kind, r.body.turn?.kind ?? null])).toEqual([['cli-hello', null], ['turn', 'goal'], ['turn', 'question']]);
    expect(seen[0]!.ack).toBe(1);
    const question = seen[2]!.body.turn;
    expect(question.elicitation.question).toBe('Which folder contains your project?');
    expect(question.elicitation.answer).toBeUndefined();

    page.send('answer', { v: 1, turn: question.id, values: { folder: 'api' } });
    const step = await wait();
    expect(codeOf(step)).toBe('CONVERSATION_STEP_DONE');
    if (step.kind !== 'refusal') throw new Error('expected a step');
    expect(step.refusal.extra).toMatchObject({ step: 'folder', answered_in: 'keep', answers: { folder: 'api' } });

    await wait();
    const project = page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn;
    expect(calls.at(-1)).toMatchObject({ folder: 'api' });
    page.send('answer', { v: 1, turn: project.id, values: { project: 'new', name: 'billing' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');

    const done = await wait();
    expect(codeOf(done)).toBe('CONVERSATION_DONE');
    if (done.kind !== 'done') throw new Error('expected done');
    expect(done.result).toMatchObject({ setup: 'complete', project: { name: 'billing' } });
    expect(calls.at(-1)).toMatchObject({ folder: 'api', project: 'new', name: 'billing' });
    const last = page.read().at(-1)!;
    expect(last.kind).toBe('end');
    expect(last.body).toMatchObject({ outcome: 'succeeded', summary: { project: { name: 'billing' }, setup_summary: SUMMARY } });
    expect(store.files.size).toBe(0);
    expect(service.flows.get(state.id)!.state).toBe('done');
    // Every goal has its outcome at the end: answered ones succeeded, one never asked (this form had no choice) skipped.
    expect((done.result.conversation as { goals: { id: string; status: string }[] }).goals.map((g) => `${g.id}:${g.status}`))
      .toEqual(['folder:succeeded', 'discover:skipped', 'setup:succeeded', 'summary:succeeded']);
  });

  test('CAP-971: with discovery to do, the Summary step waits for the agent\'s findings, which end it with the summary', async () => {
    deps = { ...deps, setup: async (answers) => {
      const r = await scriptedSetup(calls)(answers);
      if (r.kind !== 'done') return r;
      const { summary: _summary, ...rest } = r.result;
      return { kind: 'done', result: { ...rest, discover: { instructions: 'i', command: 'capy summary --findings - --json', variables: [], suggestions: {} }, files_changed: [{ path: '.env', change: 'encrypted' }] } };
    } };
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    page.send('answer', { v: 1, turn: page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn.id, values: { folder: 'api' } });
    await wait();
    await wait();
    page.send('answer', { v: 1, turn: page.read().filter((r) => r.body.turn?.kind === 'question').at(-1)!.body.turn.id, values: { project: 'new', name: 'billing' } });
    await wait();
    const done = await wait();
    if (done.kind !== 'done') throw new Error('expected done');
    expect(done.result.conversation).toMatchObject({ state: 'discovery' });
    const sent = page.read();
    expect(sent.some((r) => r.kind === 'end')).toBe(false);
    expect(store.load(USER, state.id)!.goals.find((g) => g.id === 'summary')?.status).toBe('started');
    // CAP-969: Keep shows the CLI's discovery line while the agent works; the saved goals never carry it.
    const summaryTurn = sent.filter((r) => r.body.turn?.kind === 'goal').at(-1)!.body.turn.goal;
    expect(summaryTurn).toMatchObject({ id: 'summary', status: 'started', working: DISCOVERY_COPY.working });
    expect(store.load(USER, state.id)!.goals.find((g) => g.id === 'summary')).not.toHaveProperty('working');

    // The agent hands in its findings from the subfolder the person chose, and the files setup changed are still there.
    const ended = await endWithSummary({ ...deps, folder: '/repo/api' }, { org: { id: ORG }, project: { id: 'prj_1', name: 'billing' }, branch: { name: 'development' }, summary: SUMMARY });
    expect(ended).toBe(state.id);
    const last = page.read().at(-1)!;
    expect(last.kind).toBe('end');
    expect(last.body).toMatchObject({ outcome: 'succeeded', summary: { project: { name: 'billing' }, setup: 'complete', setup_summary: { ...SUMMARY, files: [{ path: '.env', change: 'encrypted' }] } } });
    expect(store.files.size).toBe(0);
    // Nothing is waiting any more: a second submit ends nothing.
    expect(await endWithSummary(deps, { summary: SUMMARY })).toBeNull();
  });

  test('CAP-980: findings whose end record cannot reach Keep throw, so the summary says Keep was not told', async () => {
    deps = { ...deps, setup: async (answers) => {
      const r = await scriptedSetup(calls)(answers);
      if (r.kind !== 'done') return r;
      const { summary: _summary, ...rest } = r.result;
      return { kind: 'done', result: { ...rest, discover: { instructions: 'i', command: 'capy summary --findings - --json', variables: [], suggestions: {} } } };
    } };
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    page.send('answer', { v: 1, turn: page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn.id, values: { folder: '.' } });
    await wait();
    await wait();
    page.send('answer', { v: 1, turn: page.read().filter((r) => r.body.turn?.kind === 'question').at(-1)!.body.turn.id, values: { project: 'new', name: 'billing' } });
    await wait();
    await wait();
    service.failPosts(100);
    await expect(endWithSummary(deps, { summary: SUMMARY })).rejects.toThrow();
    expect(page.read().some((r) => r.kind === 'end')).toBe(false);
  });

  test('a hello without K_local (a service or another browser forging it) ends the conversation with one generic failure', async () => {
    const state = await open();
    fakePage(state, kLocal, service).hello(randomBytes(32));
    const outcome = await wait();
    expect(codeOf(outcome)).toBe('CONVERSATION_REFUSED');
    expect(store.files.size).toBe(0);
    expect(service.flows.get(state.id)!.state).toBe('cancelled');
  });

  test('a tampered page record is refused; an answer that does not fit is asked again; a stale one is not used', async () => {
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    const question = page.read().find((r) => r.body.turn?.kind === 'question')!;
    // Sent before the page had seen the question (ack below its number): counted, not used.
    page.send('answer', { v: 1, turn: question.body.turn.id, values: { folder: 'api' } }, 1);
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
    // Naming a question that is not open: counted, not used.
    page.send('answer', { v: 1, turn: 'q-999', values: { folder: 'api' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
    // Not one of the options and not matching the pattern: asked again, nothing taken.
    page.send('answer', { v: 1, turn: question.body.turn.id, values: { folder: '' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
    expect(store.load(USER, state.id)!.answers).toEqual({});
    const again = page.read().filter((r) => r.body.turn?.kind === 'question');
    expect(again).toHaveLength(1);
    expect(again[0]!.body.turn.id).not.toBe(question.body.turn.id);
    // A record whose bytes the service changed does not open.
    page.send('answer', { v: 1, turn: again[0]!.body.turn.id, values: { folder: 'api' } });
    const f = service.flows.get(state.id)!;
    const forged = f.records.at(-1)!;
    f.records[f.records.length - 1] = { ...forged, record: w.b64u(Buffer.from(w.unb64u(forged.record).map((b, i) => (i === 20 ? b ^ 1 : b)))) };
    expect(codeOf(await wait())).toBe('CONVERSATION_REFUSED');
    expect(store.files.size).toBe(0);
  });

  test('a shorter opening window from an older service still applies', async () => {
    const state = await open();
    expect(ConversationRun.expiredCode(state, now + 15 * 60_000)).toBe('CONVERSATION_NOT_OPENED');
    fakePage(state, kLocal, service).hello();
    await wait();
    const opened = store.load(USER, state.id)!;
    expect(ConversationRun.expiredCode(opened, now + 16 * 60_000)).toBeNull();
    const secret = { ...opened, secretSince: new Date(now).toISOString() };
    expect(ConversationRun.expiredCode(secret, now + 15 * 60_000 - 1)).toBeNull();
    expect(ConversationRun.expiredCode(secret, now + 15 * 60_000)).toBe('CONVERSATION_EXPIRED');
    expect(ConversationRun.expiredCode(opened, Date.parse(opened.endsAt))).toBe('CONVERSATION_EXPIRED');
  });

  test('a record lost on the way is resent on the next run, and nothing is asked twice', async () => {
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    service.failPosts(1);
    await expect(wait()).rejects.toThrow('network');
    // The page's point and the cli-hello were saved together, so a rerun can't skip the cli-hello.
    const saved = store.load(USER, state.id)!;
    expect(saved.pagePub).not.toBeNull();
    expect(saved.outbox.map((o) => [o.n, o.kind])).toEqual([[1, 'cli-hello']]);
    await wait();
    expect(store.load(USER, state.id)!.outbox).toHaveLength(0);
    await wait();
    const kinds = page.read().map((r) => r.body.turn?.kind ?? r.kind);
    expect(kinds).toEqual(['cli-hello', 'goal', 'question']);
  });

  test('one run holds the conversation; a second waits, then is told to run the wait again (exit 3)', async () => {
    const state = await open();
    service.flows.get(state.id)!.lease = randomUUID();
    const outcome = await wait({ waitSeconds: 5 });
    expect(codeOf(outcome)).toBe('CONVERSATION_LEASE_INVALID');
    if (outcome.kind !== 'refusal') throw new Error('expected a refusal');
    expect(outcome.refusal.exitCode).toBe(3);
    expect(outcome.refusal.extra?.answer).toEqual({ wait: `capy setup --wait --folder /repo --flow ${state.id} --json` });
    expect(store.files.size).toBe(1);
    // The service's lease lapses while the next run waits: it takes it.
    service.flows.get(state.id)!.lease = null;
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
  });

  test('two runs on this machine never both send: the local lock holds even when the service grants every lease', async () => {
    const state = await open();
    const release = store.lock(USER, state.id)!;
    expect(codeOf(await wait())).toBe('CONVERSATION_LEASE_INVALID');
    expect(service.flows.get(state.id)!.lease).toBeNull();
    release();
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
  });

  test('the CLI caps first open and lifetime at one hour and rejects invalid deadlines', async () => {
    const withDates = (openBy: string, endsAt: string) => ({
      ...deps, engine: { ...deps.engine, api: { ...service.api,
        create: async (input: Parameters<ConversationApi['create']>[0]) =>
          ({ ...(await service.api.create(input)), openBy, endsAt }),
      } },
    });
    const later = '2099-01-01T00:00:00Z';
    await openSetupConversation(folderForm, withDates(later, later), {});
    const state = store.list(USER)[0]!;
    const end = now + 60 * 60_000;
    expect(Date.parse(state.openBy)).toBe(end);
    expect(Date.parse(state.endsAt)).toBe(end);
    expect(ConversationRun.expiredCode(state, end - 1)).toBeNull();
    expect(ConversationRun.expiredCode(state, end)).toBe('CONVERSATION_NOT_OPENED');
    const elapsed = { ...deps, engine: { ...deps.engine, now: () => end }, now: () => end };
    expect(codeOf(await waitSetupConversation({ answers: {} }, elapsed))).toBe('CONVERSATION_NOT_OPENED');
    const refused = await openSetupConversation(folderForm, withDates(later, 'garbage'), {});
    expect(refused.kind === 'refusal' && refused.refusal.code).toBe('CONVERSATION_UNAVAILABLE');
    expect(refused.kind === 'refusal' && refused.refusal.extra?.conversation_unavailable).toEqual({ reason: 'refused', asked_as: folderForm.code });
    expect(store.files.size).toBe(0);
  });

  describe('a person in several organizations', () => {
    const A = { id: ORG, name: 'Acme' };
    const B = { id: 'org_other', name: 'Other' };
    const orgForm: Refusal = { ...folderForm, extra: { elicitation: { kind: 'form', question: 'Which org?', fields: [{ name: 'org', type: 'string', pattern: '^.+$', options: [{ value: 'a', label: 'A' }] }, { name: 'share', type: 'string', pattern: '^.+$' }], answer: { rerun: 'x' } } } };
    const inOrgs = (paired: readonly (typeof A)[], asked: (string | undefined)[] = []): ConversationSetupDeps => ({
      ...deps,
      organizations: async () => ({ userId: USER, all: [B, A], paired }),
      identity: async (orgId) => { asked.push(orgId); return { userId: USER, orgId: orgId ?? B.id, transportId: TRANSPORT }; },
    });
    const fieldsOf = (outcome: SetupOutcome): readonly string[] => (outcome.kind === 'refusal' ? (outcome.refusal.extra?.elicitation as { fields?: { name: string }[] }).fields ?? [] : []).map((f) => f.name);

    test('is not asked which one: the organization this machine is paired into is used, and the wait never asks it again', async () => {
      const asked: (string | undefined)[] = [];
      const multi = inOrgs([A], asked);
      for (const question of [folderForm, orgForm]) expect(codeOf(await openSetupConversation(question, multi, {}))).toBe('CONVERSATION_OPEN');
      const state = store.list(USER)[0]!;
      expect(state.orgId).toBe(ORG);
      fakePage(state, kLocal, service).hello();
      await waitSetupConversation({ answers: {}, waitSeconds: 1 }, multi);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((answers) => answers.org === ORG)).toBe(true);
      // The wait signs in to the conversation's organization, not the one the session happens to be on.
      expect(asked.at(-1)).toBe(ORG);
    });

    test('paired into several, is asked before Keep opens, with nothing else in the form; the answer opens it', async () => {
      const both = inOrgs([A, B]);
      const outcome = await openSetupConversation(orgForm, both, {});
      expect(codeOf(outcome)).toBe('INIT_INPUT_REQUIRED');
      expect(fieldsOf(outcome)).toEqual(['org']);
      expect(store.files.size).toBe(0);
      expect(codeOf(await openSetupConversation(folderForm, both, { org: B.id }))).toBe('CONVERSATION_OPEN');
      expect(store.list(USER)[0]!.orgId).toBe(B.id);
      // Running setup again resumes it instead of asking.
      expect(codeOf(await openSetupConversation(folderForm, both, {}))).toBe('CONVERSATION_OPEN');
      expect(store.list(USER)).toHaveLength(1);
    });

    test('a typed organization that is not theirs is refused, and nothing opens', async () => {
      expect(codeOf(await openSetupConversation(folderForm, inOrgs([A]), { org: 'nope' }))).toBe('ORG_NOT_FOUND');
      expect(store.files.size).toBe(0);
    });
  });

  test('a wait for a conversation opened in another folder does not run setup here', async () => {
    const state = await open();
    deps = { ...deps, folder: '/elsewhere' };
    const outcome = await wait({ flow: state.id });
    expect(codeOf(outcome)).toBe('CONVERSATION_NOT_FOUND');
    expect(calls).toHaveLength(0);
  });

  test('a note is cleaned, sent once and echoed; one with a link is refused; cancel ends it', async () => {
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    expect(codeOf(await wait({ note: 'see https://x.example' }))).toBe('CONVERSATION_NOTE_INVALID');
    const noted = await wait({ note: 'Found **DATABASE_URL** in\u0007 src/db.ts' });
    if (noted.kind !== 'refusal') throw new Error('expected waiting');
    expect(noted.refusal.extra?.note).toBe('Found DATABASE_URL in src/db.ts');
    expect(page.read().find((r) => r.body.turn?.kind === 'note')!.body.turn.text).toBe('Found DATABASE_URL in src/db.ts');
    const cancelled = await wait({ cancel: true });
    expect(codeOf(cancelled)).toBe('CONVERSATION_CANCELLED');
    // The page hears it from the CLI, sealed, not only from the service (MUST 8).
    expect(page.read().at(-1)).toMatchObject({ kind: 'end', body: { outcome: 'cancelled', code: 'CONVERSATION_CANCELLED' } });
    expect(service.flows.get(state.id)!.state).toBe('done');
    expect(store.files.size).toBe(0);
  });

  test('the page ending it is an authenticated end record', async () => {
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    page.read();
    // The person cancels while a wait is reading. The page's own code never picks the agent's: an end that names a
    // CLI code is still a cancel.
    let ended = false;
    deps = { ...deps, engine: { ...deps.engine, api: { ...service.api, read: async (id, after, ms) => {
      if (!ended) { ended = true; page.send('end', { v: 1, outcome: 'cancelled', code: 'CONVERSATION_DONE' }); }
      return service.api.read(id, after, ms);
    } } } };
    expect(codeOf(await wait())).toBe('CONVERSATION_CANCELLED');
    expect(store.files.size).toBe(0);
  });

  test('without the flow id, the wait picks the one conversation opened in this folder; setup again resumes it (CAP-957)', async () => {
    const first = await open();
    const again = await openSetupConversation(folderForm, deps, {});
    if (again.kind !== 'refusal') throw new Error('expected the link');
    // A second `capy setup` in the same folder hands back the open one: never two side by side.
    expect(again.refusal.extra).toMatchObject({ flow_id: first.id, resumed: true });
    expect((again.refusal.extra as { elicitation: { url: string } }).elicitation.url).toBe(`https://keep.example/flow/conversation?f=${first.id}#k=${first.k}`);
    expect(store.list(USER)).toHaveLength(1);
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
    // Two open here (left by an older CLI) still need the agent to name one.
    store.save({ ...first, id: randomUUID() });
    expect(codeOf(await wait())).toBe('CONVERSATION_CHOICE_REQUIRED');
    deps = { ...deps, folder: '/elsewhere' };
    const gone = await wait();
    expect(codeOf(gone)).toBe('CONVERSATION_NOT_FOUND');
    // Starting again still goes to Keep.
    if (gone.kind !== 'refusal') throw new Error('expected a refusal');
    expect(gone.refusal.extra?.next_command).toBe('capy setup --json');
  });

  test('a stop hands back a plain `capy setup` restart with the agent\'s title and description', async () => {
    const { restartCommand } = await import('../../src/commands/setupConversation');
    expect(restartCommand('capy')).toBe('capy setup --json');
    expect(restartCommand('capy', { title: "Set up Bob's API", description: 'Import api/.env' }))
      .toBe(`capy setup --title 'Set up Bob'\\''s API' --description 'Import api/.env' --json`);
  });
});

describe('CAP-957: every refusal reaches Keep, and conversations resume', () => {
  /** Setup as the service answers it: the folder, the project form, then each step's outcome in turn. */
  const setupThen = (after: Array<(answers: FolderAnswers) => SetupOutcome | Error>) => async (answers: FolderAnswers): Promise<SetupOutcome> => {
    calls.push(answers);
    if (answers.folder === undefined) return { kind: 'refusal', refusal: folderForm };
    if (answers.project === undefined) return { kind: 'refusal', refusal: projectForm };
    const next = after.length > 1 ? after.shift()! : after[0]!;
    const outcome = next(answers);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const complete = (answers: FolderAnswers): SetupOutcome => ({ kind: 'done', result: { ok: true, setup: 'complete', org: { id: ORG }, project: { id: 'prj_1', name: answers.name }, branch: { name: answers.branch ?? 'development' } } });
  const nameTaken = (answers: FolderAnswers): SetupOutcome => (answers.name === 'billing' ? { kind: 'refusal', refusal: {
    code: 'PROJECT_NAME_EXISTS', message: 'billing is already a project in this organization.', exitCode: 3,
    extra: { elicitation: { kind: 'form', question: 'What should the new project be called?', details: {}, display: '| Name | billing (taken) |',
      fields: [{ name: 'name', type: 'string', pattern: '^[a-z0-9-]+$', default: 'billing-2' }], answer: { rerun: 'capy setup --name <name> --json' } } },
  } } : complete(answers));
  /** Opens, says hello and answers the folder and project questions in Keep; returns the page. */
  const toProject = async (values: Record<string, string>) => {
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    const folder = page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn;
    page.send('answer', { v: 1, turn: folder.id, values: { folder: '.' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    await wait();
    const project = page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn;
    page.send('answer', { v: 1, turn: project.id, values });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    return { state, page };
  };

  test('run 20: a taken name given in Keep is said in Keep and asked again there, never handed to the agent', async () => {
    deps = { ...deps, setup: setupThen([nameTaken]) };
    const { page } = await toProject({ project: 'new', name: 'billing' });
    // The next wait hits PROJECT_NAME_EXISTS: Keep says why, then asks only the name. The agent sees only a wait.
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
    const seen = page.read();
    expect(seen.some((r) => r.body.turn?.kind === 'note' && r.body.turn.text === 'billing is already a project in this organization. Choose another name.')).toBe(true);
    const again = seen.filter((r) => r.body.turn?.kind === 'question');
    expect(again).toHaveLength(1);
    expect(again[0]!.body.turn.elicitation.fields.map((f: { name: string }) => f.name)).toEqual(['name']);
    page.send('answer', { v: 1, turn: again[0]!.body.turn.id, values: { name: 'billing-2' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    const done = await wait();
    expect(codeOf(done)).toBe('CONVERSATION_DONE');
    expect(calls.at(-1)).toMatchObject({ project: 'new', name: 'billing-2' });
  });

  test('a refused answer with no form of its own is cleared, said in Keep, and asked again by setup\'s own question', async () => {
    const branchGone = (answers: FolderAnswers): SetupOutcome => (answers.branch === 'staging'
      ? { kind: 'refusal', refusal: { code: 'BRANCH_NOT_FOUND', message: 'No branch staging.', exitCode: 1 } } : complete(answers));
    const branchForm: Refusal = { code: 'INIT_INPUT_REQUIRED', message: 'questions left', exitCode: 3, extra: { elicitation: { kind: 'form', question: 'Which branch?', details: {},
      fields: [{ name: 'branch', type: 'string', pattern: '^.+$', options: [{ value: 'development', label: 'development' }], other: true }], answer: { rerun: 'capy setup --branch <branch> --json' } } } };
    deps = { ...deps, setup: setupThen([(a) => (a.branch === undefined ? { kind: 'refusal', refusal: branchForm } : branchGone(a))]) };
    const { page } = await toProject({ project: 'new', name: 'api' });
    await wait();
    const branch = page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn;
    page.send('answer', { v: 1, turn: branch.id, values: { branch: 'staging' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
    const seen = page.read();
    expect(seen.some((r) => r.body.turn?.kind === 'note' && /staging is not a branch of this project/.test(r.body.turn.text))).toBe(true);
    const asked = seen.filter((r) => r.body.turn?.kind === 'question');
    expect(asked[0]!.body.turn.elicitation.question).toBe('Which branch?');
    expect(store.list(USER)[0]!.answers).not.toHaveProperty('branch');
    page.send('answer', { v: 1, turn: asked[0]!.body.turn.id, values: { branch: 'development' } });
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_DONE');
    expect(codeOf(await wait())).toBe('CONVERSATION_DONE');
  });

  test('any other stop, even an error thrown mid-step, is shown in Keep once, its step failed, and the same wait carries on', async () => {
    let failures = 2;
    deps = { ...deps, setup: setupThen([(a) => (failures-- > 0 ? new Error('Service unavailable (503). Run `capy setup --json` again.') : complete(a))]) };
    const { state, page } = await toProject({ project: 'new', name: 'api' });
    const stopped = await wait();
    expect(codeOf(stopped)).toBe('SERVICE_ERROR');
    if (stopped.kind !== 'refusal') throw new Error('expected a stop');
    expect(stopped.refusal.extra).toMatchObject({ flow_id: state.id, shown_in_keep: true, answer: { wait: `capy setup --wait --folder /repo --flow ${state.id} --json` } });
    const shown = page.read();
    const displays = shown.filter((r) => r.body.turn?.kind === 'note');
    // CAP-981: Keep shows fixed copy for the code, never the CLI's message, and says the answers are kept.
    expect(displays.map((r) => r.body.turn.text)).toEqual(['Capy\'s service could not finish this step. Your answers are kept. Your agent tells you what to do next, and this flow continues from here.']);
    expect(displays[0]!.body.turn.text).not.toContain('503');
    expect(shown.find((r) => r.body.turn?.kind === 'goal')!.body.turn.goal).toMatchObject({ status: 'failed' });
    // The same stop again is not repeated in Keep.
    expect(codeOf(await wait())).toBe('SERVICE_ERROR');
    expect(page.read().filter((r) => r.body.turn?.kind === 'note')).toHaveLength(0);
    // Then it goes through: setup finishes from the saved answers, with nothing asked again.
    const done = await wait();
    expect(codeOf(done)).toBe('CONVERSATION_DONE');
    if (done.kind !== 'done') throw new Error('expected done');
    expect((done.result.conversation as { goals: { status: string }[] }).goals.every((g) => g.status !== 'failed')).toBe(true);
    expect(calls.at(-1)).toMatchObject({ folder: '.', project: 'new', name: 'api' });
  });

  test('CAP-977: setup asking the exact form just answered is not posted again: the step fails in Keep once, never a loop', async () => {
    // The SlideSpeak run: the one-choice Set up form came back unchanged after every answer, and each was posted again.
    deps = { ...deps, setup: async (answers: FolderAnswers) => { calls.push(answers); return { kind: 'refusal', refusal: answers.folder === undefined ? folderForm : projectForm }; } };
    const { state, page } = await toProject({ project: 'new', name: 'api' });
    const stopped = await wait();
    expect(codeOf(stopped)).toBe('CONVERSATION_STEP_REPEATED');
    if (stopped.kind !== 'refusal') throw new Error('expected a stop');
    expect(stopped.refusal.extra).toMatchObject({ flow_id: state.id, shown_in_keep: true, answer: { wait: `capy setup --wait --folder /repo --flow ${state.id} --json` } });
    const shown = page.read();
    expect(shown.filter((r) => r.body.turn?.kind === 'question')).toHaveLength(0);
    expect(shown.filter((r) => r.body.turn?.kind === 'note')).toHaveLength(1);
    expect(shown.find((r) => r.body.turn?.kind === 'goal')!.body.turn.goal).toMatchObject({ status: 'failed' });
    // Waiting again neither posts the form nor repeats the note.
    expect(codeOf(await wait())).toBe('CONVERSATION_STEP_REPEATED');
    expect(page.read().filter((r) => r.body.turn?.kind === 'question' || r.body.turn?.kind === 'note')).toHaveLength(0);
    expect(store.list(USER)[0]!.answers).toMatchObject({ project: 'new', name: 'api' });
  });

  test('one wait with time left runs on to the next step: no agent turn per step', async () => {
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    const folder = page.read().find((r) => r.body.turn?.kind === 'question')!.body.turn;
    page.send('answer', { v: 1, turn: folder.id, values: { folder: '.' } });
    const step = await wait({ waitSeconds: 60 });
    // The same wait asked the project question in Keep after the folder, then ran out of time: one report for both.
    expect(page.read().filter((r) => r.body.turn?.kind === 'question').map((r) => r.body.turn.elicitation.question)).toEqual(['Which project?']);
    expect(codeOf(step)).toBe('CONVERSATION_STEP_DONE');
    if (step.kind !== 'refusal') throw new Error('expected a step');
    expect(step.refusal.extra).toMatchObject({ steps: [{ step: 'folder', answers: { folder: '.' } }] });
  });

  test('a restarted agent resumes the open conversation from its answers; one that ended restarts with them as flags, never the encrypt answer', async () => {
    const { state } = await toProject({ project: 'new', name: 'api' });
    // A new agent runs setup again: the same conversation comes back, already past the folder and project.
    const resumed = await openSetupConversation(folderForm, deps, {});
    if (resumed.kind !== 'refusal') throw new Error('expected the link');
    expect(resumed.refusal.extra).toMatchObject({ flow_id: state.id, resumed: true });
    expect(store.list(USER)[0]!.answers).toMatchObject({ folder: '.', project: 'new', name: 'api' });
    // The hour runs out before it finishes: the restart carries every Keep answer as a flag.
    store.save({ ...store.list(USER)[0]!, answers: { ...store.list(USER)[0]!.answers, encrypt: 'yes', share: 'no' } });
    now += 61 * 60_000;
    const expired = await waitSetupConversation({ answers: {} }, deps);
    expect(codeOf(expired)).toBe('CONVERSATION_EXPIRED');
    if (expired.kind !== 'refusal') throw new Error('expected a refusal');
    expect(expired.refusal.extra?.next_command).toBe('capy setup --folder . --project new --name api --share-setup no --json');
  });
});

describe('the record a CLI turn acknowledges', () => {
  test('is bound by its hash, matching Keep (shared vector); without it, or with another, the record does not open', () => {
    const acked = w.ackedHash('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIj');
    expect(w.b64u(acked)).toBe('_MOwVauJtFz51sE98j5E8ae7hiLWNitefZx7JuLaEHQ');
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 3 % 256));
    const header = { id: '6f1e2d3c-4b5a-4987-8a7b-6c5d4e3f2a1b', direction: 'c2p' as const, n: 3, ack: 2, kind: 'turn', name: '' };
    const nonce = Buffer.from(Array.from({ length: 12 }, (_, i) => 7 + i));
    expect(w.sealRecordWithNonceForVectors(key, { ...header, acked }, Buffer.from('{"v":1}'), nonce)).toBe('BwgJCgsMDQ4PEBESph3V323nVCTPD-uDuhbU3nPlmUuh69o');
    expect(() => w.sealRecord(key, header, Buffer.from('{"v":1}'))).toThrow();
    expect(() => w.openRecord(key, { ...header, acked: Buffer.alloc(32) }, 'BwgJCgsMDQ4PEBESph3V323nVCTPD-uDuhbU3nPlmUuh69o')).toThrow();
  });
});

describe('the page write proof', () => {
  test('the hash the CLI registers is the one Keep derives from K_local (same vector as Keep)', () => {
    const kLocalRaw = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
    const k = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i));
    expect(w.pageWriteHash(kLocalRaw, '6f1e2d3c-4b5a-4987-8a7b-6c5d4e3f2a1b', k)).toBe('bfbhgNASoFTYMRFHWJVR_dN7EPAIW94nh-QUIQZ3I4s');
  });

  test('opening registers it with the service before the link is shown', async () => {
    const state = await open();
    expect(service.flows.get(state.id)!.pageAuth).toBe(w.pageWriteHash(kLocal, state.id, w.unb64u(state.k)));
  });
});

describe('the recovery file', () => {
  test('is sealed under K_local, owner-only, and opens on no machine without it', () => {
    const home = mkdtempSync(join(tmpdir(), 'capy-conv-'));
    const root = () => join(home, 'conversations');
    {
      const key = randomBytes(32);
      const files = fileRecoveryStore(() => key, root);
      const id = randomUUID();
      const pair = w.newKeyPair();
      const state: ConversationState = {
        v: 1, id, userId: USER, orgId: ORG, projectId: '', purpose: 'setup', transportId: TRANSPORT, k: w.b64u(w.pinFor(id, pair.publicKey)),
        cliPrivate: w.b64u(pair.privateKey), cliPub: w.b64u(pair.publicKey), pagePub: null, unlock: null, protection: null,
        openBy: new Date().toISOString(), endsAt: new Date().toISOString(), folder: '/repo', sent: 0, received: 0, peerAck: 0, outbox: [],
        goals: [], pending: null, answers: { folder: 'an-answer-too-long-to-appear-by-chance' }, secretSince: null,
      };
      files.save(state);
      const dir = join(home, 'conversations', USER);
      const raw = readFileSync(join(dir, `${id}.json`), 'utf8');
      expect(raw).not.toContain(state.cliPrivate);
      expect(raw).not.toContain(state.answers.folder);
      expect(statSync(join(dir, `${id}.json`)).mode & 0o777).toBe(0o600);
      expect(files.load(USER, id)).toEqual(state);
      expect(fileRecoveryStore(() => randomBytes(32), root).load(USER, id)).toBeNull();
      expect(fileRecoveryStore(() => null, root).load(USER, id)).toBeNull();
      files.erase(USER, id);
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  test('a conversation nobody resumed is purged when the store is listed, and ids cannot climb out of the folder', () => {
    const home = mkdtempSync(join(tmpdir(), 'capy-conv-'));
    const key = randomBytes(32);
    let at = Date.parse('2026-11-29T06:00:00Z');
    const files = fileRecoveryStore(() => key, () => join(home, 'conversations'), () => at);
    const id = randomUUID();
    const pair = w.newKeyPair();
    const state: ConversationState = {
      v: 1, id, userId: USER, orgId: ORG, projectId: '', purpose: 'setup', transportId: TRANSPORT, k: w.b64u(w.pinFor(id, pair.publicKey)),
      cliPrivate: w.b64u(pair.privateKey), cliPub: w.b64u(pair.publicKey), pagePub: null, unlock: null, protection: null,
      openBy: new Date(at + 15 * 60_000).toISOString(), endsAt: new Date(at + 60 * 60_000).toISOString(), folder: '/repo', sent: 0, received: 0, peerAck: 0, outbox: [],
      goals: [], pending: null, answers: {}, secretSince: null,
    };
    files.save(state);
    expect(files.list(USER).map((s) => s.id)).toEqual([id]);
    at += 16 * 60_000;
    expect(files.list(USER)).toEqual([]);
    expect(readdirSync(join(home, 'conversations', USER))).toEqual([]);
    expect(() => files.save({ ...state, userId: '..' })).toThrow('CONVERSATION_INVALID');
    expect(files.load('..', id)).toBeNull();
    const release = files.lock(USER, id)!;
    expect(files.lock(USER, id)).toBeNull();
    release();
    const again = files.lock(USER, id)!;
    expect(again).not.toBeNull();
    again();
    // A wait the agent's tool killed leaves its lock behind: a lock whose process is gone is taken over at once.
    writeFileSync(join(home, 'conversations', USER, `${id}.lock`), '999999999:dead');
    const after = files.lock(USER, id);
    expect(after).not.toBeNull();
    // Releasing a lock someone else now holds leaves it alone.
    writeFileSync(join(home, 'conversations', USER, `${id}.lock`), `${process.pid}:other`);
    after!();
    expect(readFileSync(join(home, 'conversations', USER, `${id}.lock`), 'utf8')).toBe(`${process.pid}:other`);
  });
});

describe('a machine that pairs first (setup always asks in Keep)', () => {
  test('every setup command the pairing hands back is plain `capy setup`, with the agent\'s title and description; other commands are left alone', async () => {
    const { withIntentFlags } = await import('../../src/commands/setupCommand');
    const r: Refusal = { code: 'PAIR_APPROVAL_PENDING', message: 'x', exitCode: 3, extra: {
      next_command: 'capy setup --json',
      elicitation: { kind: 'link', answer: { wait: 'capy setup --folder api --json', other: 'capy pair --json' } },
    } };
    expect(withIntentFlags(r, 'capy', { title: 'Shop API', description: 'Set up api/' }).extra).toEqual({
      next_command: "capy setup --json --title 'Shop API' --description 'Set up api/'",
      elicitation: { kind: 'link', answer: { wait: "capy setup --folder api --json --title 'Shop API' --description 'Set up api/'", other: 'capy pair --json' } },
    });
    expect(withIntentFlags(r, 'capy').extra).toEqual(r.extra);
  });
});

describe('a page record after the first answer', () => {
  test('binds the hash of the page record before it, matching Keep (shared vector); without it, or with another, it does not open', () => {
    const prev = w.ackedHash('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIj');
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 3 % 256));
    const header = { id: '6f1e2d3c-4b5a-4987-8a7b-6c5d4e3f2a1b', direction: 'p2c' as const, n: 3, ack: 2, kind: 'end', name: '' };
    const nonce = Buffer.from(Array.from({ length: 12 }, (_, i) => 7 + i));
    const sealed = 'BwgJCgsMDQ4PEBESph3V323nVMKXf2leZlGGxorpCKUpyAQ';
    expect(w.sealRecordWithNonceForVectors(key, { ...header, prev }, Buffer.from('{"v":1}'), nonce)).toBe(sealed);
    expect(() => w.sealRecord(key, header, Buffer.from('{"v":1}'))).toThrow();
    expect(() => w.openRecord(key, { ...header, prev: Buffer.alloc(32) }, sealed)).toThrow();
    expect(() => w.sealRecord(key, { ...header, n: 2, prev }, Buffer.from('{"v":1}'))).toThrow();
  });
});

describe('CAP-957: a question carries only the keys Keep accepts', () => {
  test('chat-only field keys (ask, defaultDescription) and the answer are left out', () => {
    const form = {
      kind: 'form', question: 'Set up', answer: { flags: {} },
      fields: [{ name: 'name', type: 'string', pattern: '^.+$', default: 'billing', defaultDescription: 'The folder name', question: 'Name?', ask: { where: 'chat' },
        options: [{ value: 'a', label: 'A', description: 'Pick A', extra: true }], other: true }],
    } as never;
    const sent = asTurnElicitation(form) as { fields: Array<Record<string, unknown>> } & Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(['fields', 'kind', 'question']);
    expect(Object.keys(sent.fields[0]!).sort()).toEqual(['default', 'name', 'options', 'other', 'pattern', 'question', 'type']);
    expect(sent.fields[0]!.options).toEqual([{ value: 'a', label: 'A', description: 'Pick A' }]);
  });

  test('a folder field keeps its format, so Keep draws its choices as folders', () => {
    const form = {
      kind: 'form', question: 'Which folder?', answer: { flags: {} },
      fields: [{ name: 'folder', type: 'string', format: 'folder', pattern: '^.+$', options: [{ value: '.', label: 'Use this folder' }], other: true }],
    } as never;
    const sent = asTurnElicitation(form) as { fields: Array<Record<string, unknown>> };
    expect(sent.fields[0]!.format).toBe('folder');
  });
});

describe('CAP-981: the Keep folder bar comes from details.folder, never from the display', () => {
  const form = (details: Record<string, unknown>, display = '|  |  |\n| --- | --- |\n| Running in | /from/display |') => ({ kind: 'form' as const, question: 'q', details, display, fields: [], answer: { rerun: 'r' } });
  test('the folder is details.folder.here', () => {
    expect(keepFolder(form({ folder: { here: '/srv/repo', subfolders: [] } }))).toBe('/srv/repo');
  });
  test('a "Running in" row with no details.folder gives no folder', () => {
    expect(keepFolder(form({}))).toBeUndefined();
    expect(keepFolder(form({ folder: 'x' }))).toBeUndefined();
  });
});

describe('the end record summary (CAP-968)', () => {
  const discovery = { services: [], infrastructure: [], unmapped: [] } as never;
  const built = (count: number) => setupSummary({ project: 'billing', org: 'Acme', branch: 'development', discovery,
    names: Array.from({ length: count }, (_, i) => `SOME_FAIRLY_LONG_VARIABLE_NAME_${i}`) });
  const sealedChars = (summary: Readonly<Record<string, unknown>>) => Math.ceil((12 + encodeBody({ v: 1, outcome: 'succeeded', summary }).length + 16) / 3) * 4;

  test('carries the summary the agent gets, built by the one builder', () => {
    const summary = built(3);
    expect(endSummary({ project: { name: 'billing' }, summary }).setup_summary).toEqual(summary);
  });

  test('leaves the summary out when the whole end body would not fit one sealed record, and always fits', () => {
    for (const count of [10, 500, 900, 1_000, 1_100, 1_200, 2_000, 5_000]) {
      const result = { project: { name: 'billing' }, discovery: { blob: 'x'.repeat(6_000) }, summary: built(count) };
      expect(sealedChars(endSummary(result))).toBeLessThanOrEqual(64 * 1024);
    }
    expect(endSummary({ project: { name: 'billing' }, summary: built(5_000) }).setup_summary).toBeUndefined();
  });
});

/** A capture that never wraps the test runner's own stdout: the run's writes are pushed by the scripted setup. */
class TestCapture extends OutputCapture {
  override install(): this { return this; }
}

describe('CAP-930: each run\'s output goes to Keep, sealed, scrubbed, and before the end', () => {
  const FAKE_SECRET = 'fake-env-value-Zq81xT3vLm92QaPw';
  let capture: TestCapture;
  beforeEach(() => {
    forgetSecretsForTest();
    rememberSecrets([FAKE_SECRET]);
    capture = new TestCapture();
    deps = { ...deps, command: 'capy setup --wait --json', capture: () => capture };
  });
  const outputs = (records: ReturnType<ReturnType<typeof fakePage>['read']>) => records.filter((r) => r.kind === 'output').map((r) => r.body);

  test('the opening run\'s line waits for the hello, then every run arrives in order, each ending with the line the agent got', async () => {
    const state = await open();
    expect(store.load(USER, state.id)!.pendingOutput?.map((p) => p.run)).toEqual([1]);
    // Before the hello there is no key. A run's own output waits in memory only, never in the recovery file, so a run
    // that ends before the hello sends none of it.
    await wait();
    expect([...new Set(store.load(USER, state.id)!.pendingOutput?.map((p) => p.run))]).toEqual([1]);
    const page = fakePage(state, kLocal, service);
    page.hello();
    const first = await wait();
    const seen = page.read();
    const out = outputs(seen);
    expect([...new Set(out.map((o) => o.run))]).toEqual([1, 3]);
    expect(out.map((o) => o.seq)).toEqual(out.map((_, i) => i + 1));
    expect(out[0]!.text).toContain('$ capy setup --wait --json');
    expect(out[0]!.text).toContain('"code":"CONVERSATION_OPEN"');
    // The pin in the link's fragment never leaves the machine, sealed or not.
    expect(out[0]!.text).not.toContain(state.k);
    expect(out.at(-1)!.text).toBe(`${outcomeLine(first)}\n`);
    // The run's own output goes before its first turn, the result line last.
    const kinds = seen.map((r) => r.kind);
    expect(kinds.indexOf('output')).toBeLessThan(kinds.indexOf('turn'));
    expect(kinds.at(-1)).toBe('output');
    expect(store.load(USER, state.id)!.pendingOutput ?? []).toEqual([]);
  });

  test('the finished run\'s result line reaches Keep before the end record closes the conversation', async () => {
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    const answers: Record<string, Record<string, string>> = { 'Which folder contains your project?': { folder: '.' }, 'Which project?': { project: 'new', name: 'api' } };
    let done = await wait();
    let last = page.read();
    for (let i = 0; i < 6 && codeOf(done) !== 'CONVERSATION_DONE'; i += 1) {
      const question = last.findLast((r) => r.body.turn?.kind === 'question')?.body.turn;
      if (question) page.send('answer', { v: 1, turn: question.id, values: answers[question.elicitation.question]! });
      done = await wait();
      last = page.read();
    }
    expect(codeOf(done)).toBe('CONVERSATION_DONE');
    expect(last.at(-1)!.kind).toBe('end');
    expect(last.at(-2)).toMatchObject({ kind: 'output', body: { text: `${outcomeLine(done)}\n` } });
  });

  test('no plaintext secret reaches Keep: a value the run printed is redacted in every sealed record', async () => {
    deps = { ...deps, setup: async (answers) => {
      capture.push('stderr', `vercel: token ${FAKE_SECRET} rejected\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n`);
      return scriptedSetup(calls)(answers);
    } };
    const state = await open();
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    const all = JSON.stringify(page.read());
    expect(all).not.toContain(FAKE_SECRET);
    expect(all).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC');
    expect(all).toContain('[redacted]');
    // The service only ever held ciphertext.
    expect(JSON.stringify(service.flows.get(state.id)!.records)).not.toContain('vercel: token');
  });

  test('when the scrubber fails, the text is withheld, never sent as it was', () => {
    const failing = new OutputCapture(() => { throw new Error('scrubber broke'); });
    failing.push('stdout', `value ${FAKE_SECRET}\n`);
    expect(failing.take(true)).toEqual([{ stream: 'stdout', text: WITHHELD }]);
  });

  test('an unfinished line stays behind until the run ends, so a value written in two pieces is still seen whole', () => {
    const cap = new OutputCapture();
    cap.push('stdout', `token ${FAKE_SECRET.slice(0, 10)}`);
    expect(cap.take(false)).toEqual([]);
    cap.push('stdout', `${FAKE_SECRET.slice(10)}\nnext`);
    const sent = cap.take(false);
    expect(sent.map((c) => c.text).join('')).toBe('token [redacted]\n');
    expect(cap.take(true)).toEqual([{ stream: 'stdout', text: 'next' }]);
  });

  test('a run that writes too much is cut at a line end with a line saying so', () => {
    const cap = new OutputCapture((t) => t);
    cap.push('stdout', 'partial ');
    cap.push('stdout', `${'x'.repeat(MAX_RUN_OUTPUT_CHARS)}\nmore`);
    expect(cap.take(true).map((c) => c.text).join('')).toBe(CUT);
    const lines = new OutputCapture((t) => t);
    lines.push('stdout', `${'y'.repeat(100)}\n${'z'.repeat(MAX_RUN_OUTPUT_CHARS)}`);
    expect(lines.take(true).map((c) => c.text).join('')).toBe(`${'y'.repeat(100)}\n${CUT}`);
  });

  test('each stream keeps its own unfinished line, so the other stream writing in between sends no half value', () => {
    const cap = new OutputCapture();
    cap.push('stdout', `token ${FAKE_SECRET.slice(0, 10)}`);
    cap.push('stderr', 'warning\n');
    expect(cap.take(false)).toEqual([{ stream: 'stderr', text: 'warning\n' }]);
    cap.push('stdout', `${FAKE_SECRET.slice(10)}\n`);
    expect(cap.take(false)).toEqual([{ stream: 'stdout', text: 'token [redacted]\n' }]);
  });

  test('a conversation\'s output stops short of the service\'s caps, so every later turn and the end still go', async () => {
    const state = await open();
    store.save({ ...store.load(USER, state.id)!, outputSeq: MAX_CONVERSATION_OUTPUT_RECORDS - 2 });
    const page = fakePage(state, kLocal, service);
    page.hello();
    await wait();
    const seen = page.read();
    const out = outputs(seen);
    expect(out.at(-1)!.seq).toBe(MAX_CONVERSATION_OUTPUT_RECORDS);
    expect(out.at(-1)!.text.endsWith(CONVERSATION_CUT)).toBe(true);
    expect(store.load(USER, state.id)!.outputCut).toBe(true);
    expect(seen.some((r) => r.kind === 'turn')).toBe(true);
    await wait();
    expect(outputs(page.read()).filter((o) => o.seq > MAX_CONVERSATION_OUTPUT_RECORDS)).toEqual([]);
  });

  test('a re-scrubbed piece is split again, never over one record', () => {
    const grown = pieces({ stream: 'stdout', text: scrubbedOutput('abcd'.repeat(MAX_PIECE_CHARS / 4), (t) => t.replaceAll('abcd', '[redacted]')) });
    expect(grown.every((p) => [...p.text].length <= MAX_PIECE_CHARS)).toBe(true);
  });
});

describe('CAP-983: the pairing tab opens the conversation itself (spec 3o)', () => {
  beforeEach(() => forgetHandoff());

  test('with this run\'s handoff secret, the conversation is tagged for the tab, and the agent still shows the link', async () => {
    const secret = randomBytes(32);
    rememberHandoff(ORG, USER, secret.toString('base64url'));
    service.tabWaiting(true);
    const outcome = await openSetupConversation(folderForm, deps, {});
    if (outcome.kind !== 'refusal') throw new Error('expected the link');
    const { elicitation, flow_id: id } = outcome.refusal.extra as { elicitation: { url: string; opens_in_keep: boolean }; flow_id: string };
    const state = store.load(USER, id)!;
    // The tag the tab checks: HMAC under its secret over the id and this CLI's key.
    expect(service.flows.get(id)!.handoffTag).toBe(w.b64u(w.handoffTag(secret, id, w.unb64u(state.cliPub))));
    expect(elicitation.opens_in_keep).toBe(true);
    expect(outcome.refusal.message).toContain('Still show the human the link');
    // The link is always shown (Vincent, 2026-12-02), and the secret is used once: the next conversation has none.
    expect(elicitation.url).toBe(`https://keep.example/flow/conversation?f=${id}#k=${state.k}`);
    expect(JSON.stringify(store.load(USER, id))).not.toContain(secret.toString('base64url'));
    await waitSetupConversation({ answers: {}, cancel: true }, deps);
    const next = await openSetupConversation(folderForm, { ...deps, folder: '/other' }, {});
    if (next.kind !== 'refusal') throw new Error('expected the link');
    expect((next.refusal.extra as { elicitation: { opens_in_keep: boolean } }).elicitation.opens_in_keep).toBe(false);
  });

  test('no secret, a malformed one, another org, or no tab waiting: the agent shows the link as before', async () => {
    for (const [field, org, waiting] of [[undefined, ORG, true], ['short', ORG, true], [randomBytes(32).toString('base64url'), 'org_other', true], [randomBytes(32).toString('base64url'), ORG, false]] as const) {
      forgetHandoff();
      store = memoryRecoveryStore();
      deps = { ...deps, engine: { ...deps.engine, store } };
      rememberHandoff(org, USER, field);
      service.tabWaiting(waiting);
      const outcome = await openSetupConversation(folderForm, deps, {});
      if (outcome.kind !== 'refusal') throw new Error('expected the link');
      expect((outcome.refusal.extra as { elicitation: { opens_in_keep: boolean } }).elicitation.opens_in_keep).toBe(false);
      expect(outcome.refusal.message).toContain('Show the human the link');
    }
  });

  test('a wait does not cut short when Keep opens it: it runs its whole time like any other', async () => {
    rememberHandoff(ORG, USER, randomBytes(32).toString('base64url'));
    service.tabWaiting(true);
    await open();
    expect(codeOf(await wait())).toBe('CONVERSATION_WAITING');
  });

});

