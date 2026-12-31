/** Finds the connector a plan names: one this project already approved, the agent's own file, or Capy's catalog. */
import { createHash } from 'node:crypto';
import { renewalOutage, type AuthService } from '../auth/authService';
import { activeConnectorDeployment } from '../config/connectorDeployment';
import { createIntent, registry, reject, type Draft, type Signed } from './draftRegistry';
import { Auth, ConnectorRefused, parseConnector, type Connector, type SignInConnector } from './connector';
import { readSavedKey, sameKey, type KeyCard, type SavedKey } from './savedKey';

type Project = Readonly<{ owner: string; organization: string; project: string }>;

export enum ConnectorIssue {
  NotFound = 'CONNECTOR_NOT_FOUND',
  /** The plan names a different connector or version from the one found. */
  Mismatch = 'CONNECTOR_MISMATCH',
  Unavailable = 'CONNECTORS_UNAVAILABLE',
  /** The plan names a connector that only allows saving a key, so nobody can sign in with it. */
  KeyOnly = 'CONNECTOR_KEY_ONLY',
  /** Capy's catalog doesn't allow the organization to keep this provider's key. */
  KeyNotAllowed = 'KEY_NOT_ALLOWED',
  /** Only the organization keeps this provider's key, and the flow would put it in a project. */
  KeyNotForProjects = 'KEY_NOT_FOR_PROJECTS',
  /** Capy sent a connector this version can't read. */
  UpdateRequired = 'CLI_UPDATE_REQUIRED',
}
export class ConnectorMissing extends Error {
  constructor(readonly code: ConnectorIssue) { super(code); this.name = 'ConnectorMissing'; }
}
const refuse = (code: ConnectorIssue): never => { throw new ConnectorMissing(code); };

type Published = Readonly<{ text: string; hash: string; connector: Connector }>;
export type Found = Published & Readonly<{ connector: SignInConnector }>;
export type Proposal = Readonly<{ id: string; revision: number; bindings: Draft['bindings']; hash: string; artifact: string; specText: '' }>;
/** A saved key's connector in this project. `approval` is what the person still has to approve, and null when they already did. */
export type KeyConnector = Readonly<{ id: string; version: number; hash: string; approval: Readonly<{ id: string; revision: number; key: SavedKey }> | null }>;

const published = (text: string): Published =>
  ({ text, hash: createHash('sha256').update(text).digest('hex'), connector: parseConnector(text) });
/** One with a sign-in, which is what a plan's connector must be. */
const found = (text: string): Found => {
  const { connector, ...rest } = published(text);
  return connector.auth === Auth.OrgKey ? refuse(ConnectorIssue.KeyOnly) : { ...rest, connector };
};
/** Capy's service reads every connector before it sends one, its catalog when it starts, so a refusal here means this CLI is older than the format. */
function fromCapy<T>(text: string, read: (text: string) => T): T {
  try { return read(text); } catch (error) {
    if (error instanceof ConnectorRefused) return refuse(ConnectorIssue.UpdateRequired);
    throw error;
  }
}
/** The same flow and key always make the same request, so a retry never makes a second row. */
const requestFor = (flow: string, { service, label, environment }: SavedKey): string =>
  createHash('sha256').update(JSON.stringify([flow, service, label, environment])).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
type Name = Readonly<{ id: string; version: number }>;
const isNamed = (connector: Connector, name: Name) => connector.id === name.id && connector.version === name.version;

/** A sign-in lasts minutes and a flow's link an hour, so each request asks for the sign-in as it is now. */
const signed = (auth: AuthService): Signed => async (url, init) => {
  const token = async (rejected?: string): Promise<string> => (await auth.getValidToken(rejected))?.access_token
    ?? (renewalOutage(auth.getLastRefreshFailure()) ? refuse(ConnectorIssue.Unavailable) : reject('NOT_SIGNED_IN'));
  const send = (held: string) => fetch(url, { ...init, headers: { ...init.headers, Authorization: 'Bearer ' + held } })
    .catch(() => refuse(ConnectorIssue.Unavailable));
  const held = await token();
  const response = await send(held);
  // It ran out on the way, or this computer's clock is behind.
  return response.status === 401 ? send(await token(held)) : response;
};
const get = (auth: AuthService, path: string) =>
  signed(auth)(activeConnectorDeployment().api + path, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
/** The newest connector Capy ships for this provider, or null. */
export async function fromCatalog(auth: AuthService, id: string): Promise<Published | null> {
  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(id)) return refuse(ConnectorIssue.NotFound);
  const response = await get(auth, '/connector-releases/' + id);
  if (response.status === 404) return null;
  return response.ok ? fromCapy(await response.text(), published) : refuse(ConnectorIssue.Unavailable);
}
/** The providers Capy publishes a way to deliver to. An older service has no such list, which reads as none. */
export async function targetsInCatalog(auth: AuthService): Promise<readonly Readonly<{ id: string; label: string }>[]> {
  const response = await get(auth, '/connector-releases');
  if (response.status === 404) return [];
  const reply: unknown = response.ok ? await response.json().catch(() => null) : null;
  const targets = reply !== null && typeof reply === 'object' && 'targets' in reply ? reply.targets : null;
  // They are printed as they are, so nothing that could steer a terminal gets in.
  return Array.isArray(targets) && targets.every(t => typeof t?.id === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(t.id) && typeof t.label === 'string' && /^[^\p{C}\p{Zl}\p{Zp}]{1,80}$/u.test(t.label)) ? targets : refuse(ConnectorIssue.Unavailable);
}
/** Only Capy's reviewed catalog can say that an organization may keep a provider's key. An agent's own connector can't. Answers that connector. */
export async function checkKeyAllowed(auth: AuthService, { service, environment }: SavedKey, inProject: boolean): Promise<Published> {
  const release = await fromCatalog(auth, service) ?? refuse(ConnectorIssue.KeyNotAllowed);
  const { connector } = release;
  if (connector.auth !== Auth.OrgKey || connector.service !== service) return refuse(ConnectorIssue.KeyNotAllowed);
  const { environments } = connector.key;
  if (environment === null ? environments.length > 0 : !environments.includes(environment)) return refuse(ConnectorIssue.KeyNotAllowed);
  if (inProject && !connector.key.projectCopy) return refuse(ConnectorIssue.KeyNotForProjects);
  return release;
}

export function connectors(auth: AuthService, { owner, organization, project }: Project) {
  const drafts = registry(activeConnectorDeployment(), { org: organization, owner }, signed(auth));
  const definitions = '/orgs/' + encodeURIComponent(organization) + '/connector-definitions';
  type Listed = Readonly<{ id: string; version: number; hash: string; auth: Auth | null; saved_key?: Readonly<{ label: string; environment: string | null }> }>;
  /** Which saved key a row stands for, or null when it stands for none. */
  const keyOf = (service: string, { saved_key }: Listed) => saved_key ? readSavedKey({ service, label: saved_key.label, environment: saved_key.environment }) : null;
  const mine = async () => {
    const [all, response] = await Promise.all([drafts.list(), get(auth, definitions)]);
    if (!response.ok) return refuse(ConnectorIssue.Unavailable);
    const { specs } = await response.json() as Readonly<{ specs: readonly Listed[] }>;
    const here = all.filter(draft => draft.bindings.some(b => b.project_id === project));
    return { here, versions: specs.filter(spec => here.some(draft => draft.id === spec.id)) };
  };
  /** The exact approved text, checked against the hash that was approved. */
  const approvedText = async ({ id, version, hash }: Pick<Listed, 'id' | 'version' | 'hash'>): Promise<Found | null> => {
    const response = await get(auth, definitions + '/' + encodeURIComponent(id) + '/' + version);
    if (!response.ok) return null;
    const { artifact, specText } = await response.json() as Readonly<{ artifact: string; specText: string }>;
    // Only this format is stored without a separate spec.
    if (specText !== '') return null;
    const release = fromCapy(artifact, found);
    return release.hash === hash ? release : refuse(ConnectorIssue.Mismatch);
  };
  const find = async (name: Name, file?: string): Promise<Found & Readonly<{ instance?: string }>> => {
    const { versions } = await mine();
    const own = file === undefined ? undefined : found(file);
    // Nobody signs in with a service key, so its row is never the connector a plan names.
    const candidates = versions.toReversed().filter(v => v.auth !== Auth.OrgKey).filter(v => own ? v.hash === own.hash : v.version === name.version);
    const texts = await Promise.all(candidates.map(async row => ({ row, release: await approvedText(row) })));
    const approved = texts.flatMap(({ row, release }) => release && isNamed(release.connector, name) ? [{ ...release, instance: row.id }] : [])[0];
    if (approved) return approved;
    const release = own ?? found((await fromCatalog(auth, name.id) ?? refuse(ConnectorIssue.NotFound)).text);
    return isNamed(release.connector, name) ? release : refuse(ConnectorIssue.Mismatch);
  };
  /** What Keep shows for review. An unfinished or older entry for the same provider is reused, so declining leaves no pile. */
  const propose = async ({ text, hash, connector }: Found, request: string): Promise<Proposal> => {
    const { here, versions } = await mine();
    const fits = (draft: Draft) => {
      const rows = versions.filter(v => v.id === draft.id);
      return draft.service_id === connector.service && draft.bindings.length === 1 && rows.every(v => v.version < connector.version && v.auth !== Auth.OrgKey);
    };
    const draft = here.find(fits) ?? await drafts.create(createIntent(connector.service, undefined, [project]), request);
    return { id: draft.id, revision: draft.intent_revision, bindings: draft.bindings, hash, artifact: text, specText: '' };
  };
  const isApproved = async (id: string, { hash, connector }: Found) =>
    (await approvedText({ id, version: connector.version, hash }))?.hash === hash;
  /**
   * The connector of each saved key a flow uses. A service key is a connector like any other, one for each key and project.
   * Reuses this key's row, else one that nobody finished or that is from before connectors said their type.
   */
  const keyConnectors = async (keys: readonly Readonly<{ key: SavedKey; card: KeyCard }>[], flow: string): Promise<readonly KeyConnector[]> => {
    const { here, versions } = await mine();
    const next = async (left: typeof keys, taken: readonly KeyConnector[]): Promise<readonly KeyConnector[]> => {
      const [first, ...rest] = left;
      if (!first) return taken;
      const { key, card: { artifact, hash } } = first;
      const { connector: { version } } = fromCapy(artifact, published);
      const free = here.filter(draft => draft.service_id === key.service && draft.bindings.length === 1 && !taken.some(t => t.id === draft.id))
        .map(draft => ({ draft, rows: versions.filter(v => v.id === draft.id) }));
      const isThis = (row: Listed) => { const own = keyOf(key.service, row); return own !== null && sameKey(own, key); };
      const done = free.find(({ rows }) => rows.some(row => isThis(row) && row.version === version && row.hash === hash));
      if (done) return next(rest, [...taken, { id: done.draft.id, version, hash, approval: null }]);
      const older = free.filter(({ rows }) => rows.every(row => row.version < version));
      const draft = (older.find(({ rows }) => rows.some(isThis)) ?? older.find(({ rows }) => rows.every(row => row.auth === null && !row.saved_key)))?.draft
        ?? await drafts.create(createIntent(key.service, undefined, [project]), requestFor(flow, key));
      return next(rest, [...taken, { id: draft.id, version, hash, approval: { id: draft.id, revision: draft.intent_revision, key } }]);
    };
    return next(keys, []);
  };
  const isKeyApproved = async ({ id, version, hash }: KeyConnector) => {
    const response = await get(auth, definitions + '/' + encodeURIComponent(id) + '/' + version);
    return response.ok && (await response.json() as Readonly<{ hash: string }>).hash === hash;
  };
  /** Tells Capy that the organization has this connector's key, so the connector isn't pending any more. */
  const confirmKey = async ({ id }: KeyConnector) => {
    const response = await signed(auth)(activeConnectorDeployment().api + definitions + '/' + encodeURIComponent(id) + '/key-saved',
      { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return refuse(ConnectorIssue.Unavailable);
  };
  return { find, propose, isApproved, keyConnectors, isKeyApproved, confirmKey };
}
