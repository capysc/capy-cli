/**
 * CAP-981: which service each variable belongs to, from the agent's validated findings (never from the summary, which
 * is presentation only). The one place a found service name becomes an id, a name and a logo: the summary renders it,
 * and discovery records it on each variable through connect's writer.
 */
import { CATALOG, type Catalog } from './scan';
import type { Findings } from './findings';

export interface FoundService {
  /** The catalog id, or (CAP-976) the name as lowercase words joined by dashes, e.g. "Visitor Map" -> visitor-map. */
  readonly id: string;
  readonly label: string;
  /** simple-icons slug, when the catalog has one. */
  readonly logo?: string;
  /** Whether the catalog knows it (catalog services are listed first, in catalog order). */
  readonly known: boolean;
}

export function foundService(name: string, catalog: Catalog = CATALOG): FoundService {
  const key = name.toLowerCase();
  const service = catalog.services.find((s) => s.id === key || s.label.toLowerCase() === key);
  if (service !== undefined) return { id: service.id, label: service.label, ...(service.logo !== undefined ? { logo: service.logo } : {}), known: true };
  return { id: key.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'service', label: name, known: false };
}

/**
 * Each of the project's variables (`names`) that a finding claims, with its service. A variable belongs to the first
 * finding that lists it; names the project does not have are left out.
 */
export function foundServicesByVariable(findings: Pick<Findings, 'services'>, names: readonly string[], catalog: Catalog = CATALOG): ReadonlyMap<string, FoundService> {
  const have = new Set(names);
  const claimed = findings.services.flatMap(found => {
    const service = foundService(found.name, catalog);
    return found.variables.filter(name => have.has(name)).map(name => [name, service] as const);
  });
  // Last value wins in Map construction. Reverse to select the first claim,
  // then project back in discovery order.
  const first = new Map(claimed.toReversed());
  return new Map(claimed.map(([name]) => [name, first.get(name)!] as const));
}
