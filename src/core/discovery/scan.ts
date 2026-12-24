/**
 * Discovery for `capy setup` (spec 3k section 7, CAP-927): which application services and which deployment targets
 * a folder shows signs of, from NAMES and files only. It replaces pre-discovery (3g).
 *
 * - Services: a variable name in `.env`, a name the code reads (`process.env.X` and the like), or a package
 *   dependency, matched against the installed service catalog.
 * - Unmapped: names that match no provider (for example `DATABASE_URL`), with where the code reads them.
 * - Infrastructure: Dokploy, Vercel, AWS SSM and Cloudflare only (Vincent, 2026-11-26), from local files.
 *
 * Never reads a value: `.env` gives names only, `.env*` files are never read as code, and only the names a regex
 * captures leave a file. No network, no provider call, no system store.
 *
 * Pure: every input is a parameter. `walk.ts` supplies the real files.
 */
import defaults from '../../config/discovery.json';
import servicesData from '../../config/serviceCatalog.json';
import { installedData } from '../../config/installedData';
import { basename, isCode } from './targets/common';
import { targetPlugins, targetRegistry } from './targets';

export { TARGET_NEEDS } from './targets';
export { isEnvFile } from './targets/common';
export { withoutJsoncExtras, wranglerEnvironments } from './targets/cloudflare';

type Ecosystem = 'npm' | 'pypi' | 'go' | 'gem';

export interface CatalogService {
  readonly id: string;
  readonly label: string;
  /** A simple-icons slug (CAP-952). Keep vendors the mark; the CLI only ever sends the slug. */
  readonly logo?: string;
  readonly connector?: boolean;
  readonly env: readonly string[];
  readonly packages?: Partial<Record<Ecosystem, readonly string[]>>;
}

export interface Catalog {
  readonly version: number;
  readonly publicPrefixes: readonly string[];
  readonly ignore: readonly string[];
  /** Names that are signals for a deployment target (`infrastructure`), so they are neither a service nor unmapped. */
  readonly infrastructureNames: readonly string[];
  readonly services: readonly CatalogService[];
  readonly infrastructure: {
    /** `systemNames`: variables Vercel itself sets on a deployment; code that reads one runs on Vercel. */
    readonly vercel: { readonly label: string; readonly logo?: string; readonly files: readonly string[]; readonly systemNames: readonly string[] };
    readonly dokploy: { readonly label: string; readonly logo?: string; readonly composeMarker: string };
    readonly cloudflare: { readonly label: string; readonly logo?: string; readonly files: readonly string[] };
    readonly 'aws-ssm': { readonly label: string; readonly logo?: string; readonly textMarkers: readonly string[] };
  };
}

// Only reviewed installation data can contribute service names or commands.
// Invalid catalogs fail closed, independently of deployment target detection.
const textList = (values: unknown): values is readonly string[] => Array.isArray(values) &&
  values.length > 0 && values.every(value => typeof value === 'string' && value.trim().length > 0);

function validService(value: unknown): value is CatalogService {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { id, label, logo, env, packages, connector } = value as CatalogService;
  return typeof id === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(id) &&
    typeof label === 'string' && !!label.trim() && !/\p{C}/u.test(label) &&
    (logo === undefined || (typeof logo === 'string' && /^[a-z0-9]+$/.test(logo))) &&
    (connector === undefined || typeof connector === 'boolean') &&
    textList(env) && env.every(pattern => pattern.startsWith('^') && !!new RegExp(pattern, 'i')) &&
    (packages === undefined || (!!packages && typeof packages === 'object' && !Array.isArray(packages) &&
      Object.entries(packages).every(([key, names]) => ['npm','pypi','go','gem'].includes(key) && textList(names))));
}

export function readServices(input: unknown): readonly CatalogService[] {
  try {
    if (!Array.isArray(input) || !input.every(validService) ||
        new Set(input.map(service => service.id)).size !== input.length) return [];
    return input;
  } catch { return []; }
}

export const CATALOG: Catalog = {
  ...defaults, services: readServices(installedData('serviceCatalog.json', servicesData)),
};

/** The files a scan saw. Paths are relative to the folder, with `/` separators. */
export interface ScanFile {
  readonly path: string;
  /** The file's text. Only called for files the scan reads; undefined when it cannot be read. */
  readonly text: () => string | undefined;
}

export interface DiscoveryInput {
  readonly files: readonly ScanFile[];
  /** True when the walk stopped at its file cap. */
  readonly truncated: boolean;
  /** The names of the variables in the folder's `.env`. Never the values. */
  readonly envNames: readonly string[];
  /** Whether an environment variable of this name is set to something. */
  readonly envIsSet: (name: string) => boolean;
  /** The binary the next commands start with (`capy`, `capy-dev`, `capy-staging`). */
  readonly bin: string;
}

export interface DiscoveredVariable {
  readonly name: string;
  readonly in_env: boolean;
  /** Up to five `file:line` places the code reads the name. */
  readonly read_in: readonly string[];
}

export interface DiscoveredService {
  readonly provider: string;
  readonly label: string;
  readonly variables: readonly DiscoveredVariable[];
  /** Dependencies that point at the provider, as `<manifest>: <package>`. */
  readonly packages: readonly string[];
  /** `discovered` now; `connected` comes later, when Capy can fetch keys from the provider itself. */
  readonly status: 'discovered';
  /** For providers with a Capy connector: the command that connects it. It changes nothing until the human runs it. */
  readonly next?: string;
}

export interface IntegrationToken {
  /** The system store entry discovery reads. */
  readonly name: string;
  /** `present`: the fallback environment variable is set. `unknown`: setup cannot tell; the dry run in `next` can. */
  readonly state: 'present' | 'unknown';
  /** The environment variable that stands in for the system store entry. */
  readonly env: string;
  /** How an owner or admin saves the token (hidden prompt; a person runs it, in a terminal). */
  readonly set: string;
}

export interface DiscoveredTarget {
  readonly target: keyof Catalog['infrastructure'];
  readonly label: string;
  /** What was found: file paths (with `:line` for a text match), and variable names prefixed with `.env:` or `env:`. */
  readonly found: readonly string[];
  /** Environments a file names (Cloudflare `[env.*]`). Empty when no file names any. */
  readonly environments: readonly string[];
  /** The Capy deploy adapters this target maps to. */
  readonly adapters: readonly string[];
  /** For targets whose discovery needs a token from the system store. */
  readonly token?: IntegrationToken;
  /** Other system store entries discovery reads that are not secrets (a dashboard URL), and how to save each. */
  readonly settings?: readonly { readonly name: string; readonly set: string }[];
  /** What connecting this target needs, in a sentence the agent can show the human. */
  readonly needs: string;
  /** The command that comes next for this target, when one exists. It changes nothing. */
  readonly next?: string;
}

export interface Discovery {
  readonly catalog_version: number;
  readonly services: readonly DiscoveredService[];
  readonly unmapped: readonly DiscoveredVariable[];
  readonly infrastructure: readonly DiscoveredTarget[];
  /** `truncated`: the walk stopped at its file cap. `names_capped`: a list below stopped at its cap. */
  readonly scanned: { readonly files: number; readonly truncated: boolean; readonly names_capped: boolean };
}

const MAX_PLACES = 5;
/** At most this many distinct names from one file (a bundled file can read thousands), and in `unmapped`. */
const MAX_NAMES_PER_FILE = 100;
const MAX_UNMAPPED = 100;

/**
 * The usual environment-name shape only: upper case, digits and `_`. A lowercase or mixed-case capture is most likely
 * a value pasted where the name belongs (`getenv("sk_live_...")`) or a method (`process.env.toString`), and is never
 * reported.
 */
const NAME = '([A-Z_][A-Z0-9_]*)(?![A-Za-z0-9_])';
const Q = `["'\`]`;
/** The forms code reads an environment variable in. Each captures the NAME only. */
const READ_PATTERNS: readonly RegExp[] = [
  new RegExp(`process\\.env\\.${NAME}`, 'g'),
  new RegExp(`process\\.env\\[\\s*${Q}${NAME}${Q}\\s*\\]`, 'g'),
  new RegExp(`import\\.meta\\.env\\.${NAME}`, 'g'),
  new RegExp(`Deno\\.env\\.get\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`os\\.environ\\[\\s*${Q}${NAME}${Q}\\s*\\]`, 'g'),
  new RegExp(`os\\.environ\\.get\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`os\\.getenv\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`os\\.Getenv\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`os\\.LookupEnv\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`(?<![A-Za-z0-9_.])ENV\\[\\s*${Q}${NAME}${Q}\\s*\\]`, 'g'),
  new RegExp(`(?<![A-Za-z0-9_.])ENV\\.fetch\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`env::var(?:_os)?\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`(?<![A-Za-z_.])getenv\\(\\s*${Q}${NAME}${Q}`, 'g'),
  new RegExp(`System\\.get_env\\(\\s*${Q}${NAME}${Q}`, 'g'),
];

function lineStarts(text: string): number[] {
  return [0, ...Array.from(text.matchAll(/\n/g), (m) => m.index! + 1)];
}

function lineAt(starts: readonly number[], index: number, low = 0, high = starts.length - 1): number {
  if (low >= high) return low + 1;
  const mid = (low + high + 1) >> 1;
  return starts[mid] <= index ? lineAt(starts, index, mid, high) : lineAt(starts, index, low, mid - 1);
}

/**
 * Upper-case strings that are values, not names: AWS key ids (`AKIA...`), and any long run with no `_` at all, which
 * env names almost always have. Such a capture is never reported.
 */
function looksLikeValue(name: string): boolean {
  return /^(AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{12,}$/.test(name) || (name.length >= 20 && !name.includes('_'));
}

export interface NamesRead {
  /** Each name, with up to five `file:line` places, in the order the files came. */
  readonly places: Map<string, string[]>;
  /** True when a file read more distinct names than the per-file cap, and the rest were left out. */
  readonly capped: boolean;
}

export function namesReadByCode(files: readonly ScanFile[]): NamesRead {
  // Fold a balanced tree of bounded summaries. Each file can be released
  // before the next one is read, even for bundles with many repeated reads.
  if (files.length > 1) {
    const mid = Math.floor(files.length / 2);
    const left = namesReadByCode(files.slice(0, mid));
    const right = namesReadByCode(files.slice(mid));
    const entries = Array.from(right.places, ([name, lines]) => {
      const previous = left.places.get(name) ?? [];
      return [name, [...new Set([...previous, ...lines])].slice(0, MAX_PLACES)] as const;
    });
    return { places: new Map([...left.places, ...entries]), capped: left.capped || right.capped };
  }

  const file = files[0];
  const text = file && isCode(file.path) ? file.text() : undefined;
  if (text === undefined) return { places: new Map(), capped: false };
  const matches = READ_PATTERNS.flatMap(pattern =>
    Array.from(text.matchAll(pattern), m => ({ name: m[1], index: m.index ?? 0 })))
    .filter(({ name }) => !looksLikeValue(name));
  const names = [...new Set(matches.map(({ name }) => name))];
  const accepted = new Set(names.slice(0, MAX_NAMES_PER_FILE));
  const starts = matches.length ? lineStarts(text) : [];
  const places = matches.reduce((seen, { name, index }) => {
    const previous = seen.get(name) ?? [];
    if (!accepted.has(name) || previous.length >= MAX_PLACES) return seen;
    const at = `${file.path}:${lineAt(starts, index)}`;
    return previous.includes(at) ? seen : new Map([...seen, [name, [...previous, at]] as const]);
  }, new Map<string, string[]>());
  return { places, capped: names.length > MAX_NAMES_PER_FILE };
}

/** The name with a framework's public prefix removed, so `NEXT_PUBLIC_STRIPE_KEY` matches `^STRIPE_`. */
function withoutPublicPrefix(name: string, catalog: Catalog): string {
  const upper = name.toUpperCase();
  const prefix = catalog.publicPrefixes.find((p) => upper.startsWith(p) && upper.length > p.length);
  return prefix === undefined ? upper : upper.slice(prefix.length);
}

export function serviceFor(name: string, catalog: Catalog): CatalogService | undefined {
  const bare = withoutPublicPrefix(name, catalog);
  return catalog.services.find((service) => service.env.some((pattern) => new RegExp(pattern, 'i').test(bare)));
}

/** The dependencies each manifest names, by ecosystem. Rough on purpose: names only, no versions, no lockfiles. */
export function dependencies(files: readonly ScanFile[]): { readonly manifest: string; readonly ecosystem: Ecosystem; readonly name: string }[] {
  const add = (manifest: string, ecosystem: Ecosystem, names: Iterable<string>) =>
    Array.from(names, (name) => ({ manifest, ecosystem, name }));
  return files.flatMap((file) => {
    const name = basename(file.path);
    if (name === 'package.json') {
      const text = file.text();
      if (text === undefined) return [];
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        const keys = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
          .flatMap((key) => (json[key] !== null && typeof json[key] === 'object' ? Object.keys(json[key] as object) : []));
        return add(file.path, 'npm', new Set(keys));
      } catch {
        // An unreadable manifest is a hint lost, never a failure.
      }
    } else if (name === 'requirements.txt' || (name.startsWith('requirements') && name.endsWith('.txt'))) {
      const text = file.text() ?? '';
      return add(file.path, 'pypi', text.split('\n').map((line) => line.trim().match(/^([A-Za-z0-9_.-]+)/)?.[1]).filter((n): n is string => n !== undefined));
    } else if (name === 'pyproject.toml') {
      const text = file.text() ?? '';
      const names = [...text.matchAll(/^\s*["']([A-Za-z0-9_.-]+)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;].*)?["'],?\s*$/gm)].map((m) => m[1]);
      const poetry = [...text.matchAll(/^([A-Za-z0-9_.-]+)\s*=\s*["{]/gm)].map((m) => m[1]);
      return add(file.path, 'pypi', new Set([...names, ...poetry]));
    } else if (name === 'go.mod') {
      const text = file.text() ?? '';
      return add(file.path, 'go', [...text.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}\/[^\s]+)\s+v[0-9]/gm)].map((m) => m[1]));
    } else if (name === 'Gemfile') {
      const text = file.text() ?? '';
      return add(file.path, 'gem', [...text.matchAll(/^\s*gem\s+["']([^"']+)["']/gm)].map((m) => m[1]));
    }
    return [];
  });
}

function packageMatches(pattern: string, name: string, ecosystem: Ecosystem): boolean {
  if (pattern.endsWith('/')) return name.startsWith(pattern);
  if (ecosystem === 'pypi') return name.toLowerCase().replace(/_/g, '-') === pattern.toLowerCase().replace(/_/g, '-');
  if (ecosystem === 'go') return name === pattern || name.startsWith(`${pattern}/`) || name.startsWith(`${pattern}-`);
  return name === pattern;
}

function services(input: DiscoveryInput, readByCode: Map<string, string[]>, catalog: Catalog): { services: DiscoveredService[]; unmapped: DiscoveredVariable[]; capped: boolean } {
  const ignored = new Set(catalog.ignore.map((name) => name.toUpperCase()));
  const infrastructure = catalog.infrastructureNames.map((pattern) => new RegExp(pattern, 'i'));
  const inEnv = new Set(input.envNames);
  const names = [...new Set([...input.envNames, ...readByCode.keys()])].toSorted();
  const classified = names.map((name) => ({
    variable: { name, in_env: inEnv.has(name), read_in: readByCode.get(name) ?? [] },
    service: serviceFor(name, catalog)?.id,
  }));
  const unmapped = classified.flatMap(({ variable, service }) =>
    service === undefined && !ignored.has(variable.name.toUpperCase()) &&
    !infrastructure.some((pattern) => pattern.test(variable.name)) ? [variable] : []);
  const deps = dependencies(input.files);
  const found = catalog.services.flatMap((service): DiscoveredService[] => {
    const variables = classified.flatMap((entry) => entry.service === service.id ? [entry.variable] : []);
    const packages = [...new Set(deps
      .filter((dep) => (service.packages?.[dep.ecosystem] ?? []).some((pattern) => packageMatches(pattern, dep.name, dep.ecosystem)))
      .map((dep) => `${dep.manifest}: ${dep.name}`))];
    if (variables.length === 0 && packages.length === 0) return [];
    return [{
      provider: service.id,
      label: service.label,
      variables,
      packages,
      status: 'discovered',
      ...(service.connector === true ? { next: `${input.bin} connect ${service.id}` } : {}),
    }];
  });
  return { services: found, unmapped: unmapped.slice(0, MAX_UNMAPPED), capped: unmapped.length > MAX_UNMAPPED };
}

/** What connecting each deployment target needs, in a sentence the agent can show the human. */
/** What this folder shows signs of. Every list is empty when it shows none. */
export function discover(input: DiscoveryInput, catalog: Catalog = CATALOG): Discovery {
  const read = namesReadByCode(input.files);
  const found = services(input, read.places, catalog);
  return {
    catalog_version: catalog.version,
    services: found.services,
    unmapped: found.unmapped,
    infrastructure: targetPlugins.flatMap((plugin) => plugin.detect(input, catalog, read.places)),
    scanned: { files: input.files.length, truncated: input.truncated, names_capped: read.capped || found.capped },
  };
}

/**
 * A deployment target the agent found that the scan didn't (CAP-971): its label, what it needs and its token state,
 * with nothing in `found` (the agent's evidence is kept with its findings).
 */
export function targetFor(target: DiscoveredTarget['target'], input: Pick<DiscoveryInput, 'envIsSet' | 'bin'>, catalog: Catalog = CATALOG): DiscoveredTarget {
  const plugin = targetRegistry[target];
  return {
    target, label: catalog.infrastructure[target].label, found: [], environments: [], needs: plugin.needs,
    adapters: plugin.adapters.slice(0, 1),
    ...(plugin.token ? { token: plugin.token(input) } : {}),
  };
}
