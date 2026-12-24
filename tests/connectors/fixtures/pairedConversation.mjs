import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { openConversation } from '../../../src/conversation/engine';
import { memoryRecoveryStore } from '../../../src/conversation/recovery';
import { leasedFlow } from '../../../src/portable/leasedFlow';
assert.ok(process.env.KEEP_APP, 'Set KEEP_APP to the Keep checkout');
const keep = path => import(resolve(process.env.KEEP_APP, path));
const { fakeService, hkdfKey, USER, ORG, TRANSPORT } = await keep('tests/fixtures/conversationC1Harness.ts');
const { PageSession } = await keep('src/lib/conversation/c1/session.ts');
export const { keepConversationView } = await keep('src/lib/conversation/c1/view.ts');
const { SCHEME } = await keep('src/lib/conversation/wire.ts');

// Only the relay is in memory. Use the CLI engine and Keep page for both sides.
export async function connect(projectId = 'project') {
  const id = randomUUID();
  const relay = fakeService();
  const store = memoryRecoveryStore();
  const local = randomBytes(32);
  const expires = new Date(Date.now() + 300_000).toISOString();
  const posted = Promise.withResolvers();
  const api = {
    create: async () => ({ id, openBy: expires, endsAt: expires }),
    pageAuth: async (_, hash) => relay.setPageAuth(hash),
    lease: async () => ({ leaseId: randomUUID(), last: relay.last, pagePub: relay.pagePub(), openBy: expires, endsAt: expires }),
    release: async () => {},
    read: async (_, after) => ({
      records: relay.records.filter(r => r.direction === 'p2c' && r.n > after),
      pagePub: relay.pagePub(), state: relay.state(),
    }),
    post: async (_, record) => {
      relay.cli(record);
      if (record.kind === 'turn' && store.load(USER, id)?.pending) posted.resolve();
      return 'stored';
    },
    cancel: async () => relay.end('cancelled'),
  };
  const deps = { api, store, localRoot: () => local, sleep: () => Bun.sleep(5) };
  const state = await openConversation(deps, {
    userId: USER, orgId: ORG, projectId, transportId: TRANSPORT, purpose: 'add', folder: '.',
  });
  const page = await PageSession.open({ api: relay.api }, {
    info: { id, side: 'page', scheme: SCHEME, organization: { id: ORG }, project: { id: projectId },
      purpose: state.purpose, state: 'active', cliPub: state.cliPub, transportId: TRANSPORT,
      pagePub: null, pageKey: null, last: relay.last },
    k: Buffer.from(state.k, 'base64url'), userId: USER, orgId: ORG,
    kLocal: await hkdfKey(local), unlock: 'fresh', protection: 'passkey',
  });
  return { conversation: leasedFlow(deps, state), page, posted: posted.promise, relay, organization: ORG, user: USER };
}
export async function pair() {
  const { conversation: { flow }, page, posted } = await connect();
  assert.equal((await flow.next(Date.now() + 3000)).kind, 'hello');
  return { flow, page, posted };
}
