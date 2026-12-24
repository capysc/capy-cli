import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';

const etc = process.platform === 'darwin' ? '/private/etc' : '/etc';
const parents = process.platform === 'darwin' ? ['/', '/private', etc] : ['/', etc];
const directory = etc + '/capy/connectors';
const trusted = (info: Stats) => info.uid === 0 && (info.mode & 0o022) === 0;
const regular = (info: Stats, max: number) => trusted(info) && info.isFile() &&
  info.nlink === 1 && info.size > 0 && info.size <= max;

function read(name: 'release.json' | 'release.sha256', max: number): Buffer {
  const path = directory + '/' + name;
  const before = lstatSync(path);
  if (!regular(before, max)) throw Error('UNTRUSTED_RELEASE');
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(file);
    if (!regular(opened, max) || before.dev !== opened.dev || before.ino !== opened.ino)
      throw Error('UNTRUSTED_RELEASE');
    const bytes = readFileSync(file);
    if (bytes.length !== opened.size) throw Error('INVALID_RELEASE');
    return bytes;
  } finally { closeSync(file); }
}

type Release = Readonly<{ digest: string; guidedPages?: Readonly<Record<string, string>>; inputHandlers: Readonly<Record<string, string>>; policy: Readonly<{ version: 1; publicResources: readonly string[]; profiles: readonly unknown[] }>; discovery: readonly unknown[] }>;

// One independently pinned snapshot for both discovery and execution. No
// package, environment, checkout, home or CLI installation can select this path.
function load(): Release | undefined {
  try {
    if (process.platform === 'win32' || !constants.O_NOFOLLOW) return;
    for (const path of [...parents, etc + '/capy', directory]) {
      const info = lstatSync(path);
      if (!trusted(info) || !info.isDirectory()) return;
    }
    const expected = read('release.sha256', 65).toString('utf8');
    const bytes = read('release.json', 64 * 1024 * 1024);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (expected !== digest && expected !== digest + '\n') return;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = JSON.parse(text);
    if (value?.policy?.version !== 1 || !Array.isArray(value.policy.profiles) ||
        !Array.isArray(value.services) || !Array.isArray(value.discovery) || !Array.isArray(value.releases)) return;
    const classes = value.policy.publicResources;
    if (!Array.isArray(classes) || classes.length > 128 || new Set(classes).size !== classes.length ||
        classes.some((id: unknown) => typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,62}$/.test(id))) return;
    const handlers = value.inputHandlers;
    if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers) ||
        Object.entries(handlers).some(([key, source]) => typeof source !== 'string' ||
          !source.length || Buffer.byteLength(source) > 16384 ||
          createHash('sha256').update(source).digest('hex') !== key) ||
        value.policy.profiles.some((p: { inputs?: readonly {handler: string}[] }) =>
          p.inputs?.some(rule => !Object.hasOwn(handlers, rule.handler)))) return;
    const pages = value.guidedPages;
    if (pages !== undefined && (!pages || typeof pages !== 'object' || Array.isArray(pages) ||
        Object.entries(pages).some(([hash, page]) => !/^[a-f0-9]{64}$/.test(hash) || typeof page !== 'string'))) return;
    return { digest, guidedPages: pages, policy: value.policy, discovery: value.discovery, inputHandlers: handlers };
  } catch { return; }
}

export const connectorRelease = load();

// A running flow must not outlive withdrawal or replacement of its reviewed policy.
export const currentRelease = () => !!connectorRelease && load()?.digest === connectorRelease.digest;
