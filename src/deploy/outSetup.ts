/** Finds a new target in the provider's lists, or asks for its settings with the questions its connector declares. Knows no provider. */
import inquirer from 'inquirer';
import { OptionUse, type KeyConnector, type Out, type OutFind, type OutPlace } from '../flow/connector';
import { ERROR_CODES } from '../types/index';
import type { AdapterCallContext, TargetSetup } from './adapter';
import { settleAddress, type AddressStore } from './outAddress';
import { COMMON_OPTIONS, connectorAdapter, placeFor, type OutKey } from './outAdapter';
import { START } from './outFind';
import { askTheRest, confirmed, followLink, pickedOf, type Picked, type Way } from './outPick';
import { outSender, ownAddressProblem, type OutSend } from './outSend';

const DIM = (line: string): string => `\x1b[90m${line}\x1b[0m`;
const usable = ({ options }: OutPlace): readonly string[] => Object.keys(options).filter(name => options[name] !== OptionUse.Unused);

/** What a place is called in the list: the questions that only it needs answered. */
function placeName(out: Out, place: OutPlace): string {
  const own = usable(place).filter(name => place.options[name] === OptionUse.Required && !out.places.every(({ options }) => options[name] === OptionUse.Required));
  return (own.length ? own : usable(place)).map(name => out.asks[name]).join(', ');
}

async function choosePlace<P extends OutPlace>(out: Readonly<{ asks: Out['asks']; places: readonly P[] }> & Out, label: string, existing: Readonly<Record<string, string>>): Promise<P> {
  if (out.places.length === 1) return out.places[0];
  const current = placeFor(out, existing);
  const { place } = await inquirer.prompt([{ type: 'list', name: 'place', message: `Which setting names the place in ${label}?`,
    choices: out.places.map((value, i) => ({ name: placeName(out, value), value: i })), default: current ? out.places.indexOf(current) : 0 }]);
  return out.places[place];
}

export async function askForOptions(out: Out, label: string, existing: Readonly<Record<string, string>>): Promise<Record<string, string>> {
  const place = await choosePlace(out, label, existing);
  const problem = (name: string, answer: string): string | true => {
    if (!answer.trim()) return place.options[name] === OptionUse.Required ? 'this one is needed' : true;
    return typeof out.address !== 'string' && name === out.address.option ? ownAddressProblem(answer) ?? true : true;
  };
  // An empty answer to a question with a default gives the default, so a saved optional setting is kept or dropped first.
  const saved = usable(place).filter(name => place.options[name] === OptionUse.Optional && existing[name]);
  const keeps: Record<string, boolean> = saved.length === 0 ? {} : await inquirer.prompt(saved.map(name => ({
    type: 'confirm', name, message: `Keep "${existing[name]}"? (${out.asks[name]})`, default: true })) as never);
  const kept = saved.filter(name => keeps[name]);
  const answers: Record<string, string> = await inquirer.prompt(usable(place).filter(name => !kept.includes(name)).map(name => ({
    type: 'input', name, message: `${out.asks[name]}:`, default: saved.includes(name) ? undefined : existing[name], validate: (answer: string) => problem(name, answer) })) as never);
  const carried = [...kept, ...COMMON_OPTIONS].filter(name => Object.hasOwn(existing, name)).map(name => [name, existing[name]] as const);
  return Object.fromEntries([...carried, ...Object.entries(answers).map(([name, answer]) => [name, answer.trim()] as const).filter(([, answer]) => answer !== '')]);
}

type Findable = OutPlace & Readonly<{ find: OutFind }>;
const answerTo = async (question: Readonly<{ type: 'input' | 'confirm'; message: string; default?: unknown; validate?: (answer: string) => string | true }>, name: string): Promise<unknown> =>
  (await inquirer.prompt([{ ...question, name }]) as Readonly<Record<string, unknown>>)[name];

/** By link when it leads all the way, else from the lists. `stopped`: the lists ended before a whole place was picked. */
async function pick(out: Out, label: string, places: readonly Findable[], send: OutSend): Promise<Readonly<{ place: Findable; picked: Picked; stopped?: Way }>> {
  const link = String(await answerTo({ type: 'input', message: `Paste its link from ${label}, or press Enter to choose from a list:` }, 'link')).trim();
  const ways = await places.reduce<Promise<readonly Readonly<{ place: Findable; way: Way }>[]>>(async (before, place) =>
    [...await before, { place, way: link ? await followLink(place.find, send, link) : { trail: START, left: place.find.steps } }], Promise.resolve([]));
  const led = ways.find(({ way }) => way.left.length === 0);
  const chosen = led?.place ?? await choosePlace({ ...out, places }, label, {});
  const way = await askTheRest(chosen.find, send, ways.find(({ place }) => place === chosen)!.way);
  if (way.left.length > 0) return { place: chosen, picked: pickedOf(chosen.find, way.trail), stopped: way };
  const picked = await confirmed(chosen.find, way.trail);
  return picked ? { place: chosen, picked } : pick(out, label, places, send);
}

/** What the lists can't say. A setting that counts only in another environment isn't asked. */
async function askWhatIsLeft(out: Out, place: Findable, options: Readonly<Record<string, string>>): Promise<Readonly<Record<string, string>>> {
  const left = usable(place).filter(name => !Object.hasOwn(options, name) && !Object.hasOwn(place.find.options, name) &&
    !place.records?.narrow.some(narrow => narrow.option === name && options[place.records!.environment.option] !== narrow.environment));
  const answers: Record<string, string> = left.length === 0 ? {} : await inquirer.prompt(left.map(name => ({ type: 'input', name, message: `${out.asks[name]}:`,
    validate: (answer: string) => answer.trim() || place.options[name] !== OptionUse.Required ? true : 'this one is needed' })) as never);
  return { ...options, ...Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, answer.trim()] as const).filter(([, answer]) => answer !== '')) };
}

/** The key for the lists. The address was typed a moment ago, so a person can agree to it before one is saved. */
async function keyForLists(connector: KeyConnector & Readonly<{ out: Out }>, options: Readonly<Record<string, string>>, ctx: AdapterCallContext): Promise<OutKey | undefined> {
  const find = async (approved: boolean): Promise<OutKey | undefined> => {
    const adapter = connectorAdapter(connector, options, { approved, asksWhichKey: true, keyOpensList: true });
    return (await adapter.resolveAccess!(adapter, { name: '', kind: connector.id, branch: '', vars: [], mode: 'ci', options }, ctx)).resolvedOutKey;
  };
  const key = await find(false);
  if (!key || key.ok || key.code !== ERROR_CODES.SYSTEM_STORE_ADDRESS_MISSING || typeof connector.out.address === 'string') return key;
  const host = new URL(options[connector.out.address.option]).host;
  return await answerTo({ type: 'confirm', message: `Capy will send your ${connector.label} key to ${host} to list what is there. Continue?`, default: true }, 'send') ? find(true) : key;
}

type Delivering = KeyConnector & Readonly<{ out: Out }>;
type Asked = Pick<TargetSetup, 'existingOpts' | 'orgId' | 'keyLabel' | 'readOnly'>;
type Settings = Readonly<{ options: Record<string, string>; productionBranch?: string }>;

/** Sets up a target, with the address the organization saved as the suggestion. The first address typed is saved for it, never in a preview. */
export async function setUpTarget(connector: Delivering, input: Asked, devMode: boolean): Promise<Settings> {
  const { out: { address }, label } = connector;
  const { existingOpts, orgId, readOnly } = input;
  if (typeof address === 'string' || orgId === undefined) return findSettings(connector, input, devMode, undefined);
  const openStore = async (): Promise<AddressStore> => (await import('../system/systemStore')).openSystemStore({ orgId, devMode });
  // Only an admin can read or save it. Neither ever stops the setup: the person can type the address.
  const stored = existingOpts[address.option] ? undefined : await openStore().then(store => store.get(address.saved) ?? undefined, () => undefined);
  const settings = await findSettings(connector, input, devMode, stored);
  const typed = settings.options[address.option];
  if (typed === existingOpts[address.option] || typed === stored) return settings;
  const found = await settleAddress({ savedName: address.saved, flag: typed, dryRun: readOnly === true, openStore, ofTarget: () => undefined }).catch(() => null);
  if (found === null || 'problem' in found) return settings;
  if (found.saved) console.error(DIM(`Saved the ${label} address for your organization.`)); // COPY-FLAG
  else if (found.note?.code === 'BASE_URL_NOT_SAVED' && found.note.reason === ERROR_CODES.SYSTEM_STORE_ADMIN_ONLY) {
    console.error(DIM(`Not saved for your organization: only admins can save the ${label} address.`)); // COPY-FLAG
  }
  return settings;
}

/** A saved target is edited as its settings, and so is a new one when the lists can't be read. */
async function findSettings(connector: Delivering, { existingOpts, orgId, keyLabel }: Asked, devMode: boolean, storedAddress: string | undefined): Promise<Settings> {
  const { out, label } = connector;
  const places = out.places.filter((place): place is Findable => place.find !== undefined);
  const own = typeof out.address === 'string' ? null : out.address.option;
  if (places.length === 0 || placeFor(out, existingOpts)) return { options: await askForOptions(out, label, { ...(own !== null && storedAddress && { [own]: storedAddress }), ...existingOpts }) };
  const at: Record<string, string> = own === null ? {} : { [own]: String(await answerTo({ type: 'input', message: `${out.asks[own]}:`, default: existingOpts[own] ?? storedAddress,
    validate: answer => ownAddressProblem(answer) ?? true }, own)).trim() };
  const typed = async (why: string, places: readonly OutPlace[] = out.places, { options, branch }: Picked = { options: {} }) => {
    console.log(`  ${why} Type the settings instead.`);
    return { options: await askForOptions({ ...out, places }, label, { ...existingOpts, ...at, ...options }), ...(branch !== undefined && { productionBranch: branch }) };
  };
  // Never asks for a key and never saves one: this also runs for a preview.
  const key = await keyForLists(connector, at, { orgId, devMode, interactive: false, ...(keyLabel !== undefined && { keyLabel }) });
  if (!key?.ok) return typed(`Capy can't list what is in ${label} yet${key ? `: ${key.reason}` : ''}.`);
  const send = outSender(out, at, key.key, { sleep: ms => new Promise(done => setTimeout(done, ms)) });
  const { place, picked, stopped } = await pick(out, label, places, send);
  if (stopped) return typed(stopped.failure ? `Capy couldn't list everything in ${label} (${stopped.failure.message}).` : `This key sees nothing there in ${label}.`, [place], picked);
  return { options: { ...await askWhatIsLeft(out, place, { ...at, ...picked.options }) }, ...(picked.branch !== undefined && { productionBranch: picked.branch }) };
}
