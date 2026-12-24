import type { Catalog, DiscoveredTarget, DiscoveryInput } from '../scan';
import { type TargetPlugin, isNamed } from './common';

/** JSONC to JSON: drops line and block comments outside strings, and trailing commas. */
export function withoutJsoncExtras(text: string): string {
  const stripped = text.replace(/"(?:\\[\s\S]|[^"\\])*"?|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    (part) => part.startsWith('"') ? part : '');
  return stripped.replace(/,(\s*[}\]])/g, '$1');
}

/** Environment names a wrangler file declares: `[env.NAME]` in TOML, the keys of `"env"` in JSON. */
export function wranglerEnvironments(path: string, text: string): string[] {
  if (path.endsWith('.toml')) {
    return [...new Set([...text.matchAll(/^\s*\[{1,2}env\.([A-Za-z0-9_-]+)/gm)].map((m) => m[1]))];
  }
  try {
    const json = JSON.parse(withoutJsoncExtras(text)) as { env?: Record<string, unknown> };
    return json.env !== undefined && typeof json.env === 'object' ? Object.keys(json.env) : [];
  } catch {
    return [];
  }
}

function cloudflare(input: DiscoveryInput, catalog: Catalog): DiscoveredTarget[] {
  const rule = catalog.infrastructure.cloudflare;
  const wrangler = input.files.filter((file) => rule.files.some((name) => isNamed(file.path, name)));
  if (wrangler.length === 0) return [];
  const detected = wrangler.map((file) => {
    const text = file.text() ?? '';
    return {
      environments: wranglerEnvironments(file.path, text),
      adapter: /pages_build_output_dir/.test(text) ? 'cf-pages' : 'cf-worker',
    };
  });
  return [{
    target: 'cloudflare',
    label: rule.label,
    found: wrangler.map((file) => file.path),
    environments: [...new Set(detected.flatMap((item) => item.environments))].toSorted(),
    adapters: [...new Set(detected.map((item) => item.adapter))].toSorted(),
    needs: cloudflareTarget.needs,
  }];
}

export const cloudflareTarget = {
  id: 'cloudflare',
  needs: 'A Cloudflare API token that can edit Workers or Pages. Setup cannot connect it yet; `capy deploy` does.', // COPY-FLAG
  adapters: ['cf-worker', 'cf-pages'],
  fillCommand: 'capy deploy --target cf-worker (or --target cf-pages)',
  detect: cloudflare,
} as const satisfies TargetPlugin;
