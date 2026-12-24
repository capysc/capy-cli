import type { Catalog, DiscoveredTarget, DiscoveryInput, IntegrationToken, ScanFile } from '../scan';

type PromptInput = Pick<DiscoveryInput, 'envIsSet' | 'bin'>;
export type TargetPlugin = Readonly<{
  id: DiscoveredTarget['target'];
  needs: string;
  adapters: readonly string[];
  token?: (input: PromptInput) => IntegrationToken;
  fillCommand?: string;
  detect: (input: DiscoveryInput, catalog: Catalog, reads: ReadonlyMap<string, readonly string[]>) => readonly DiscoveredTarget[];
}>;

const CODE_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.astro',
  '.py', '.go', '.rb', '.rs', '.php', '.ex', '.exs',
]);

export function basename(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

export function extension(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot);
}

/** `.env`, `.env.local`, `.env.example`: never read as code, whatever they hold. */
export function isEnvFile(path: string): boolean {
  return basename(path).startsWith('.env');
}

export function isCode(path: string): boolean {
  return !isEnvFile(path) && CODE_EXTENSIONS.has(extension(path));
}

/** A path is `file` itself, or `file` in a subfolder (monorepos). */
export function isNamed(path: string, file: string): boolean {
  return path === file || path.endsWith(`/${file}`);
}

/** Report availability and a setup command without reading any token value. */
export function token(input: Pick<DiscoveryInput, 'envIsSet' | 'bin'>, name: string, env: string): IntegrationToken {
  return { name, state: input.envIsSet(env) ? 'present' : 'unknown', env, set: `${input.bin} system set ${name}` };
}

/** `path:line` for each line of the file holding one of the markers. */
export function markerLines(file: ScanFile, markers: readonly string[], anyCase = false): string[] {
  const text = file.text();
  if (text === undefined) return [];
  const lines = text.split('\n');
  return lines.flatMap((line, i) => {
    const body = anyCase ? line.toLowerCase() : line;
    const matched = markers.some((marker) => body.includes(anyCase ? marker.toLowerCase() : marker));
    return matched ? [`${file.path}:${i + 1}`] : [];
  });
}
