/** Sets a flow up on this computer, opens it in Keep and conducts it. This process lives exactly as long as the flow. */
import { rmSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { location } from '../commands/connectorLocation';
import { resolveContext, SAVED_KEY_SOURCE, writeAndSync, writeImportedAndSync } from '../commands/connectors/shared';
import { variableExists } from '../commands/pipedWrite';
import { createLocationDecryptor } from '../commands/secretsValueDecryptor';
import { realConversationDeps } from '../commands/setupConversation';
import { activeConnectorDeployment } from '../config/connectorDeployment';
import { conversationUrl, openConversation } from '../conversation/engine';
import type { SavedPick } from '../conversation/protocol';
import { leasedFlow, waitForPage } from './leasedFlow';
import { FlowRuntimeError } from '../errors/flowRuntimeError';
import { hashValue } from '../sync/compareSecrets';
import { pinnedHashes, readSnapshot } from '../sync/commit';
import { syncFolder, type GateOptions } from '../sync/gate';
import { CapyError, ERROR_CODES, type ConnectorMetadata } from '../types/index';
import { codeOf } from './codeOf';
import { conduct, type Saved } from './conduct';
import { checkKeyAllowed, connectors } from './findConnector';
import { heldValue } from './heldValue';
import type { FlowPlan } from './plan';
import { readPick } from './readPick';
import { type KeyCard, type KeySaved, type SavedKey } from './savedKey';
import { organizationKeys } from './savedKeys';
import { savable, settle, syncAround, type Choose, type Now } from './settle';
import { allRecords, createFlowFolder, FlowStatus, heldFolder, readRecord, socketPath, writeRecord, type FlowRecord } from './record';

const fail = (code: string): never => { throw new FlowRuntimeError(code); };

/** Says which saved key a branch uses. Only for a key the organization has. */
const usesKey = ({ service, label, environment }: SavedKey): ConnectorMetadata => ({ created_at: Math.floor(Date.now() / 1000), fingerprint: 'hidden',
  provider: service, label, source: SAVED_KEY_SOURCE, ...(environment ? { mode: environment } : {}) });

const toolFolder = (flow: string) => socketPath(flow) + '-tool';

const describe = ({ action, savedKey, keyVariable, save }: FlowPlan, provider?: string) => {
  if (savedKey) return { title: (action === 'add' ? 'Save ' : 'Replace ') + savedKey.label + ' key', // COPY-FLAG
    description: 'Saves a key that owners and admins can copy into projects' + (keyVariable === undefined ? '.' : ', and ' + save.map(v => v.name).join(', ') + ' in this project.') }; // COPY-FLAG
  const subject = save.length === 1 ? save[0].name : save.length + ' variables'; // COPY-FLAG
  return { title: (action === 'add' ? 'Add ' : 'Replace ') + (provider ? provider + ' credentials' : subject), // COPY-FLAG
    description: 'Saves ' + save.map(v => v.name).join(', ') + '.' }; // COPY-FLAG
};

export async function runFlow(flow: string, plan: FlowPlan, connectorFile?: string): Promise<void> {
  const api = activeConnectorDeployment().api;
  const { binding, auth } = await location(api, true);
  const { project, organization, owner, branch } = binding;
  const names = plan.save.map(v => v.name);
  const { savedKey, keyVariable } = plan;
  const inProject = !savedKey || keyVariable !== undefined;
  const keys = organizationKeys({ organization, owner }, api);
  // Before anyone is asked for a value that could not be saved.
  const checked = async (key: SavedKey): Promise<KeyCard> => {
    const { text, hash } = await checkKeyAllowed(auth, key, inProject);
    return { artifact: text, hash, saved: await keys.check(key, plan.action) };
  };
  const card = savedKey && await checked(savedKey);
  const sync = (more: GateOptions = {}) => syncFolder(process.cwd(), { devMode: true, json: true, nonTty: true, ...more });
  // Only the save settles conflicts. One it couldn't settle stops the flow here, before anything is made.
  const synced = await sync();
  if (!synced.ok && !savable(synced.conflict, names)) return fail(synced.code);
  const checkedContext = async () => {
    const ctx = await resolveContext({ apiUrl: api, devMode: true, interactive: false, json: true, refuse: code => fail(code) });
    return ctx.orgId !== organization || ctx.projectId !== project || ctx.userId !== owner || ctx.branch !== branch ? fail('PROJECT_CHANGED') : ctx;
  };
  const began = await checkedContext();
  if (inProject && plan.action === 'edit' && names.some(name => !variableExists(began, name))) return fail('VARIABLE_MISSING');
  const projectName = began.keep.project_name;
  const source = connectors(auth, binding);
  const release = plan.connector ? await source.find(plan.connector, connectorFile) : undefined;
  if (!plan.connector && connectorFile !== undefined) return fail('CONNECTOR_MISMATCH');
  const deps = await realConversationDeps({ apiUrl: api, devMode: true, setup: async () => fail('NOT_SIGNED_IN') });
  const identity = await deps.identity();
  if (!identity || identity.orgId !== organization || identity.userId !== owner) return fail('NOT_SIGNED_IN');

  // A flow whose process died can't be answered any more, so its Keep page is closed and this one takes over.
  const records = allRecords();
  // It could not discard what it held either.
  // A tool's sign-in is removed when its flow ends, but not if the computer lost power.
  records.filter(r => r.terminal).flatMap(r => [heldFolder(r.flow), toolFolder(r.flow)]).forEach(path => rmSync(path, { recursive: true, force: true }));
  const open = deps.engine.store.list(owner).filter(s => s.folder === deps.folder && s.orgId === organization);
  if (open.some(s => !records.some(r => r.conversation === s.id && r.terminal))) return fail('FLOW_ALREADY_OPEN');
  await Promise.all(open.map(async s => {
    await deps.engine.api.cancel(s.id).catch(() => undefined);
    deps.engine.store.erase(owner, s.id);
  }));

  const about = describe(plan, release?.connector.label);
  const conversation = await openConversation(deps.engine, { ...identity, projectId: project, folder: deps.folder, purpose: plan.action,
    about, listing: { ...about, branch, names } });
  const { id, openBy, endsAt } = conversation;
  const others = (ctx: typeof began) => Object.fromEntries(Object.entries(ctx.localPlaintext).filter(([name]) => !names.includes(name)));
  const folder = (ctx: typeof began) => Object.fromEntries(Object.entries(ctx.localPlaintext).flatMap(([name, value]) =>
    names.includes(name) ? [[name, hashValue(value)]] : []));
  const look = async (ctx: typeof began): Promise<Now> =>
    ({ seen: await readSnapshot(ctx.serviceClient, project, branch, ctx.projectKey), folder: folder(ctx) });
  // Saving rewrites the folder from Capy, so an edit made there since the last sync goes to Capy first. The person has
  // chosen by now. If Capy moved again they are asked again before that sync, so cancelling leaves the folder as it was.
  const settled = async (compared: Now) => {
    const latest = async (ctx: typeof began) => {
      const { seen } = await look(ctx);
      if (names.some(name => seen.entries[name]?.hash !== compared.seen.entries[name]?.hash)) throw new CapyError('Capy changed while saving.', ERROR_CODES.SECRETS_STALE_BASE); // COPY-FLAG
      return { ctx, seen };
    };
    const ctx = await checkedContext();
    // Edited in the folder while the person was choosing.
    if (!isDeepStrictEqual(folder(ctx), compared.folder)) return fail('SECRETS_CONFLICT');
    if (synced.ok && isDeepStrictEqual(others(ctx), others(began))) return { ctx, seen: compared.seen };
    await latest(ctx);
    await syncAround(names, sync);
    return latest(await checkedContext());
  };
  const write = async (values: readonly Saved[], now: Now) => {
    const created_at = Math.floor(Date.now() / 1000);
    const { ctx, seen } = await settled(now);
    const entryFor = ({ name, credential }: Saved): { entry?: ConnectorMetadata | null } => {
      const facts = { created_at, fingerprint: 'hidden' };
      // The organization doesn't have this one yet, so nothing may say it does.
      if (name === keyVariable) return { entry: null };
      if (credential?.savedKey) return { entry: usesKey(credential.savedKey) };
      // A value the person gave in Keep did not come from the connector.
      if (!release || credential?.entered) return {};
      return { entry: { ...facts, provider: release.connector.service, label: release.connector.label, source: credential?.source ?? 'chosen', mode: 'api',
        definition_version: release.connector.version, definition_hash: release.hash } };
    };
    await writeImportedAndSync(ctx, values.map(value => ({ varName: value.name, value: value.value, ...entryFor(value) })), { push: true, seen });
  };
  const saveVariables = (values: readonly Saved[], choose: Choose) => settle({ action: plan.action, values, began: pinnedHashes(began.keep, branch), write, choose,
    read: async () => look(await checkedContext()) });
  /** The variable may have changed since. Then the branch no longer uses the key, and nothing is noted. */
  const noteKey = async (name: string, value: string, key: SavedKey) => {
    const ctx = await checkedContext();
    const { seen } = await look(ctx);
    if (seen.entries[name]?.hash === hashValue(value)) await writeAndSync(ctx, name, undefined, { push: true, seen, connector: usesKey(key) });
  };
  const save = async (values: readonly Saved[], choose: Choose) => {
    if (!savedKey) return { names: await saveVariables(values, choose) };
    const { value } = values.find(({ name }) => name === (keyVariable ?? names[0])) ?? fail('VALUES_INCOMPLETE');
    if (!inProject) return { names, keySaved: await keys.save(savedKey, value, plan.action) };
    // The project goes first, because its save can ask about a conflict and the person can still say no to both.
    await keys.check(savedKey, plan.action);
    const saved = await saveVariables(values, choose);
    const kept = await keys.save(savedKey, value, plan.action).then((keySaved): Readonly<{ keySaved: KeySaved }> => ({ keySaved }), (error: unknown) => ({ keyFailed: codeOf(error) }));
    // shortcut: a failed note leaves a branch that doesn't say which key it uses, and nothing reports it. Repair it once something lists the projects that use a key.
    if ('keySaved' in kept && keyVariable !== undefined && saved.includes(keyVariable)) await noteKey(keyVariable, value, savedKey).catch(() => undefined);
    return { names: saved, ...kept };
  };
  const readPicked = async (pick: SavedPick) => {
    const { orgId, userId, serviceClient } = await checkedContext();
    return readPick(pick, createLocationDecryptor(orgId, userId, serviceClient), async () => (await serviceClient.getSecretIndex(orgId)).rows);
  };
  createFlowFolder(flow);
  const record = (facts: Pick<FlowRecord, 'revision' | 'status' | 'steps' | 'held' | 'terminal'>) => writeRecord({ flow, owner: process.pid,
    connector: plan.connector && plan.connector.id + '@' + plan.connector.version, action: plan.action, folder: deps.folder, conversation: id, ...facts });
  record({ revision: 0, status: FlowStatus.Person, steps: [], held: [], terminal: false });
  try {
    process.send?.({ code: 'CONVERSATION_OPEN', elicitation: { kind: 'link', open_by: openBy, ends_at: endsAt,
      url: conversationUrl(deps.keepOrigin, conversation, deps.engine.localRoot) } });
    // Waiting here keeps the lease free until the page is really there. conduct() reports a page that never opened.
    await waitForPage(deps.engine, id, Date.parse(openBy));
    await conduct({ id: flow, plan, release, ...(card ? { card } : {}), branch, projectName, redirect: deps.keepOrigin + '/flow/oauth/callback',
      conversation: leasedFlow(deps.engine, conversation), openBy: Date.parse(openBy), deadline: Date.parse(endsAt),
      held: names.map(name => ({ name, ...heldValue(binding, flow, name) })),
      propose: source.propose, isApproved: source.isApproved,
      keyConnectors: source.keyConnectors, isKeyApproved: source.isKeyApproved, confirmKey: source.confirmKey, readPick: readPicked, readKey: async (service, label) => {
        const found = await keys.read(service, label);
        // The catalog may have stopped allowing it since it was saved, or it was never saved through a flow.
        const { text, hash } = await checkKeyAllowed(auth, found.key, true);
        return { ...found, card: { artifact: text, hash, saved: found.saved } };
      }, save, record, socket: socketPath(flow), toolFolder: toolFolder(flow) });
  } catch (error) {
    // Nobody is listening once the link is out, so the reason goes where status can show it.
    const last = readRecord(flow);
    if (!last.terminal) writeRecord({ ...last, revision: last.revision + 1, status: FlowStatus.Failed, terminal: true, code: codeOf(error) });
    throw error;
  } finally {
    // Still there only when something failed before the flow could end itself.
    if (deps.engine.store.load(owner, id)) {
      await deps.engine.api.cancel(id).catch(() => undefined);
      deps.engine.store.erase(owner, id);
    }
    [socketPath(flow), toolFolder(flow)].forEach(path => rmSync(path, { recursive: true, force: true }));
  }
}
