/** Run by runFlowSave.test.ts in a throwaway folder: the real runFlow, sync and writer. Only the Keep page is a stand-in. Prints one JSON line per fact. */
import { mock } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Encryptor } from '../../src/crypto/encryptor';
import { deriveResourceId } from '../../src/crypto/resourceId';
import { ProjectManager } from '../../src/core/projectManager';
import { FileManager } from '../../src/files/fileManager';
import type { Session } from '../../src/flow/conduct';
import type { KeySaved, SavedKey } from '../../src/flow/savedKey';
import type { Difference, Choose } from '../../src/flow/settle';
import { hashValue } from '../../src/sync/compareSecrets';
import { readLocalPlaintext } from '../../src/sync/commit';
import { syncFolder } from '../../src/sync/gate';
import { SyncEngine } from '../../src/sync/syncEngine';
import type { KeepFile } from '../../src/types/index';
import { BRANCH, ORG_ID, PROJECT_ID, USER_ID } from '../helpers/pipedHarness';

type Values = Readonly<Record<string, string>>;
type Edits = Readonly<{ hand?: Values; mate?: Values; race?: Values }>;
/** What happens, in order: before the flow, while it runs, and while each question is open. */
export type Case = Readonly<{ git: boolean; action: 'add' | 'edit'; save: readonly string[]; copied?: SavedKey; saved?: KeySaved; read?: SavedKey; setup?: SavedKey; keyVariable?: string; storeFails?: true; noted?: SavedKey; between?: Values; before?: Edits; during?: Edits;
  answers?: readonly (Edits & Readonly<{ pick: 'local' | 'remote' | 'cancel' }>)[] }>;

const [root, key, input] = process.argv.slice(2);
const test = JSON.parse(input) as Case;
const say = (fact: object) => console.log('FACT ' + JSON.stringify(fact));
const files = new FileManager(process.cwd());
const start: Values = { A: 'old', OTHER: 'o' };

const keepOf = (values: Values): KeepFile => ({ version: '3.0', org_id: ORG_ID, project_id: PROJECT_ID, project_name: 'piped-test',
  variables: Object.fromEntries(Object.entries(values).map(([name, value]) =>
    [name, [{ resource_id: deriveResourceId(BRANCH, name), branch: BRANCH, value_hash: hashValue(value) }]])) });
const put = (file: string, values: Values) => writeFileSync(join(root, file), JSON.stringify({ keep: keepOf(values), blobs: {
  [SyncEngine.computeKeepHash(keepOf(values), BRANCH)]: Object.entries(values).map(([name, value]) =>
    name + '=capy:' + deriveResourceId(BRANCH, name) + ':' + Encryptor.encrypt(value, key)).join('\n') } }));
const server = (): Values => {
  const { keep, blobs } = JSON.parse(readFileSync(join(root, 'store.json'), 'utf8')) as { keep: KeepFile; blobs: Values };
  return Object.fromEntries(Object.entries(files.parseEnvContent(blobs[SyncEngine.computeKeepHash(keep, BRANCH)] ?? ''))
    .map(([name, line]) => [name, files.decryptValue(line, key)]));
};
/** What Capy holds, not the folder. */
const note = (name = test.save[0]) => (JSON.parse(readFileSync(join(root, 'store.json'), 'utf8')) as { keep: KeepFile }).keep.variables[name]?.find(e => e.branch === BRANCH)?.connector;
/** Everything Capy holds except the notes. */
const withoutNotes = () => JSON.stringify(JSON.parse(readFileSync(join(root, 'store.json'), 'utf8')), (name, value) => name === 'connector' ? undefined : value);
const apply = ({ hand, mate, race }: Edits = {}) => {
  if (hand) writeFileSync('.env', [...readFileSync('.env', 'utf8').split('\n').filter(line => !Object.keys(hand).some(name => line.startsWith(name + '='))),
    ...Object.entries(hand).map(([name, value]) => name + '=' + value)].join('\n'));
  if (mate) put('store.json', { ...server(), ...mate });
  if (race) put('race.json', { ...server(), ...race });
};
const word = (hash: string | null) => hash === null ? null : ['old', 'mate', 'mate2', 'hand', 'flow'].find(value => hashValue(value) === hash);

const engine = await import('../../src/conversation/engine');
mock.module('../../src/conversation/engine', () => ({ ...engine, conversationUrl: () => 'x', openConversation: async () => ({ id: 'c',
  openBy: new Date(Date.now() + 60_000).toISOString(), endsAt: new Date(Date.now() + 600_000).toISOString() }) }));
mock.module('../../src/commands/setupConversation', () => ({ realConversationDeps: async () => ({ folder: process.cwd(), keepOrigin: 'http://localhost',
  identity: async () => ({ orgId: ORG_ID, userId: USER_ID }), engine: { api: { cancel: async () => 0 }, store: { list: () => [], load: () => undefined, erase: () => 0 } } }) }));
const deployment = await import('../../src/config/connectorDeployment');
mock.module('../../src/config/connectorDeployment', () => ({ ...deployment, activeConnectorDeployment: () => ({ api: process.env.CAPY_API_URL, keep: 'http://localhost' }) }));
const leased = await import('../../src/flow/leasedFlow');
mock.module('../../src/flow/leasedFlow', () => ({ ...leased, leasedFlow: () => ({}), waitForPage: async () => 0 }));
mock.module('../../src/flow/findConnector', () => ({ checkKeyAllowed: async (_: unknown, { service }: SavedKey, inProject: boolean) => { if (service !== 'examplemail' && (service !== 'ours' || inProject)) throw Object.assign(Error(), { code: service === 'ours' ? 'KEY_NOT_FOR_PROJECTS' : 'KEY_NOT_ALLOWED' }); return { text: 'connector', hash: 'h' }; },
  connectors: () => ({ find: async () => undefined }) }));
mock.module('../../src/flow/savedKeys', () => ({ organizationKeys: () => ({ read: async () => ({ key: test.read, value: 'flow', saved: test.saved ?? null }),
  check: async (checked: SavedKey, action: string) => { say({ checked: [checked, action] }); return test.saved ?? null; },
  save: async (stored: SavedKey, value: string, action: string) => { if (test.storeFails) throw Object.assign(Error(), { code: 'NETWORK_ERROR' }); say({ stored: [stored, value, action], project: server(), ...(test.keyVariable ? { noteThen: note() ?? null, heldThen: withoutNotes() } : {}) }); apply({ mate: test.between }); return { by: USER_ID, at: '2026-12-28T00:00:00.000Z' }; } }) }));
const choose = mock<Choose>(async (rows: readonly Difference[]) => {
  say({ asked: rows.map(({ name, pinned, local, remote }) => [name, word(pinned), word(local), word(remote)]) });
  const answer = test.answers?.[choose.mock.calls.length - 1];
  if (!answer) throw Error('Nobody was meant to be asked.');
  apply(answer);
  if (answer.pick === 'cancel') throw Object.assign(Error('cancelled'), { code: 'DECLINED' });
  return Object.fromEntries(rows.map(({ name }) => [name, answer.pick as never]));
});
mock.module('../../src/flow/conduct', () => ({ conduct: async (session: Pick<Session, 'readKey' | 'card'> & Readonly<{ save: (values: readonly object[], choose: Choose) => ReturnType<Session['save']> }>) => {
  if (session.card) say({ card: session.card });
  apply(test.during);
  if (test.read) {
    const { key, card } = await session.readKey(test.read.service, test.read.label);
    say({ read: key, card });
  }
  const { names, ...rest } = await session.save(test.save.map(name => ({ name, value: 'flow', ...(test.copied ? { credential: { value: 'flow', created: false, source: '', savedKey: test.copied } } : {}) })), choose);
  say({ saved: names, ...rest });
} }));

put('store.json', start);
if (test.noted) {
  const stored = JSON.parse(readFileSync(join(root, 'store.json'), 'utf8')) as { keep: KeepFile; blobs: Values };
  const [entry] = stored.keep.variables.A;
  const keep = { ...stored.keep, variables: { ...stored.keep.variables, A: [{ ...entry, connector: { created_at: 1, fingerprint: 'hidden', provider: test.noted.service, label: test.noted.label, source: 'saved-key' } }] } };
  writeFileSync(join(root, 'store.json'), JSON.stringify({ ...stored, keep }));
}
if (test.git) {
  files.writeKeepFile(keepOf(start));
  files.writeEncryptedEnvFile({ ...start }, key, undefined, keepOf(start), BRANCH);
}
const ready = await syncFolder(process.cwd(), { devMode: true, json: true, nonTty: true });
if (!ready.ok) throw Error(ready.code);
apply(test.before);
const { runFlow } = await import('../../src/flow/run');
const { readPlan } = await import('../../src/flow/plan');
await runFlow(randomUUID(), readPlan({ version: 2, action: test.action, connector: null, ...(test.setup ? { savedKey: test.setup } : {}), ...(test.keyVariable ? { keyVariable: test.keyVariable } : {}), save: test.save.map(name => ({ name, from: null })),
  steps: [{ id: 'enter', title: 'Enter it' }, { id: 'finish', title: 'Save it' }] })).catch((error: { code?: string; message: string }) => say({ stopped: error.code ?? error.message }));
if (test.keyVariable) say({ note: note() ?? null, held: withoutNotes() });
if (test.copied || test.keyVariable) say({ entry: new ProjectManager().readKeepFile()?.variables[test.save[0]]?.find(e => e.branch === BRANCH)?.connector });
say({ capy: server(), folder: readLocalPlaintext(files, key) });
process.exit(0);
