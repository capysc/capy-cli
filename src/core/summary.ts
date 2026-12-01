/**
 * The setup summary (CAP-952, spec 3k §6.1): everything that is hooked up, in two sections, Detected services and
 * Deployments (Vincent: "Detected services", one collapsed row per service with its variable count). One object, built here, that every surface renders: the terminal table (`summaryLines`), the agent's
 * markdown (`summaryMarkdown`), and Keep's sealed summary turn and card (which draw the logo from the slug).
 *
 * CAP-981 (Vincent, 2026-12-01): presentation only. It is never written to a file, never read back, and nothing is
 * recorded from it into keep.lock or deploy.json, and no decision branches on it.
 *
 * Names only, never a value. Logos are simple-icons slugs from the catalog: Keep vendors the marks, and a row without
 * a slug shows its initial. Pure: no I/O.
 */
import type { KeepService } from '../types/index';
import { CATALOG, serviceFor, type Catalog, type CatalogService, type Discovery, type DiscoveredTarget } from './discovery/scan';
import type { Findings } from './discovery/findings';

export interface SummaryIntegration {
  readonly id: string;
  readonly label: string;
  readonly logo?: string;
  readonly names: readonly string[];
}

export type DeploymentState = 'connected' | 'needs_token';

export interface SummaryDeployment {
  readonly id: DiscoveredTarget['target'];
  readonly label: string;
  readonly logo?: string;
  readonly state: DeploymentState;
  /** What connecting it needs, in the catalog's words (for the agent; the card shows the state only). */
  readonly needs: string;
}

export interface SetupSummary {
  readonly project: string | null;
  readonly org: string | null;
  readonly branch: string | null;
  readonly variable_count: number;
  /** One row per service the catalog knows, connectors first, then in catalog order. Shown collapsed: name and count. */
  readonly services: readonly SummaryIntegration[];
  /** Names no integration claims, sorted. */
  readonly other: readonly string[];
  readonly deployments: readonly SummaryDeployment[];
}

export interface SummaryInput {
  readonly project: string | null;
  readonly org: string | null;
  readonly branch: string | null;
  /** The project's variable names (never values). */
  readonly names: readonly string[];
  readonly discovery: Pick<Discovery, 'infrastructure'>;
  /** "Discover application services" turned off (CAP-936): names are not matched to services, so all are Other. */
  readonly groupServices?: boolean;
  /**
   * The agent's discovery (CAP-971): when given, services are the ones it found, not the catalog's guesses. Its
   * deployments are passed in `discovery.infrastructure`.
   */
  readonly findings?: Pick<Findings, 'services'>;
}

export const SUMMARY_COPY = {
  /** The title on top of every copy of the summary (Vincent, 2026-12-01). */
  title: 'Project Summary', // COPY-FLAG
  services: 'Detected services', // COPY-FLAG
  deployments: 'Detected Deployment Targets', // COPY-FLAG
  other: 'Other', // COPY-FLAG
  noServices: 'No variables yet.', // COPY-FLAG
  noDeployments: 'No deployment found.', // COPY-FLAG
  state: { connected: 'Connected', needs_token: 'Needs a token' } as Readonly<Record<DeploymentState, string>>, // COPY-FLAG
  count: (n: number): string => `${n} ${n === 1 ? 'variable' : 'variables'}`, // COPY-FLAG
  /** What the terminal prints when no findings are kept yet: a prompt the person copies to an agent to run discovery. */
  rediscoverPrompt: (bin: string): string => `Run \`${bin} summary --json\` in this folder and follow its \`discover.instructions\`: read the codebase to work out which services it really uses, which of its variables belong to each, and where it deploys, then submit that.`, // COPY-FLAG
  deploymentColumn: 'Deployment', // COPY-FLAG
  stateColumn: 'State', // COPY-FLAG
  serviceColumn: 'Service', // COPY-FLAG
  variablesColumn: 'Variables', // COPY-FLAG
} as const;

/**
 * CAP-976: what keep.lock's `services` holds: the Detected services rows (not Other), with no variable names. The
 * service indexes it for Keep's home card.
 */
export function keepServices(summary: SetupSummary): KeepService[] {
  return summary.services.map(({ id, label, logo }) => (logo === undefined ? { id, label } : { id, label, logo }));
}

export function setupSummary(input: SummaryInput, catalog: Catalog = CATALOG): SetupSummary {
  const names = [...new Set(input.names)].sort();
  if (input.findings !== undefined && input.groupServices !== false) return { ...foundSummary(input, input.findings, names, catalog), deployments: deploymentsOf(input, catalog) };
  const byService = new Map<string, string[]>();
  const other: string[] = [];
  for (const name of names) {
    const service = input.groupServices === false ? undefined : serviceFor(name, catalog);
    if (service === undefined) other.push(name);
    else byService.set(service.id, [...(byService.get(service.id) ?? []), name]);
  }
  const services = catalogOrder(catalog).flatMap((service) => {
    const found = byService.get(service.id);
    return found === undefined ? [] : [{ id: service.id, label: service.label, ...(service.logo !== undefined ? { logo: service.logo } : {}), names: found }];
  });
  return { project: input.project, org: input.org, branch: input.branch, variable_count: names.length, services, other, deployments: deploymentsOf(input, catalog) };
}

/** Connectors first, then the rest of the catalog, in catalog order. */
function catalogOrder(catalog: Catalog): CatalogService[] {
  return [...catalog.services.filter((s) => s.connector === true), ...catalog.services.filter((s) => s.connector !== true)];
}

/**
 * The summary from the agent's findings (CAP-971). A service the catalog knows (by id or label) gets its label and
 * logo and its place in catalog order; any other keeps the agent's name, shows its initial, and comes after, in the
 * agent's order. A service with none of the project's names has no row. Names no service claims are Other.
 */
function foundSummary(input: SummaryInput, findings: Pick<Findings, 'services'>, names: readonly string[], catalog: Catalog): Omit<SetupSummary, 'deployments'> {
  const have = new Set(names);
  const claimed = new Set<string>();
  const known = new Map<string, SummaryIntegration>();
  const unknown: SummaryIntegration[] = [];
  for (const found of findings.services) {
    const own = found.variables.filter((name) => have.has(name) && !claimed.has(name));
    own.forEach((name) => claimed.add(name));
    const key = found.name.toLowerCase();
    const service = catalog.services.find((s) => s.id === key || s.label.toLowerCase() === key);
    if (service !== undefined) {
      const row = known.get(service.id);
      known.set(service.id, { id: service.id, label: service.label, ...(service.logo !== undefined ? { logo: service.logo } : {}), names: [...(row?.names ?? []), ...own].sort() });
    } else {
      // CAP-976: an id is lowercase words joined by dashes (keep.lock's `services`, Keep's home card), e.g. "Azure OpenAI" -> azure-openai.
      unknown.push({ id: key.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'service', label: found.name, names: [...own].sort() });
    }
  }
  const services = [...catalogOrder(catalog).flatMap((s) => known.get(s.id) ?? []), ...unknown].filter((row) => row.names.length > 0);
  return { project: input.project, org: input.org, branch: input.branch, variable_count: names.length, services, other: names.filter((name) => !claimed.has(name)) };
}

function deploymentsOf(input: SummaryInput, catalog: Catalog): SummaryDeployment[] {
  return input.discovery.infrastructure.map((target): SummaryDeployment => {
    const logo = catalog.infrastructure[target.target]?.logo;
    return {
      id: target.target,
      label: target.label,
      ...(logo !== undefined ? { logo } : {}),
      state: target.token?.state === 'present' ? 'connected' : 'needs_token',
      needs: target.needs,
    };
  });
}

/** The muted line under the project name: organization, branch and count, whichever are known. */
export function summaryHeader(summary: SetupSummary): { readonly title: string; readonly detail: string } {
  const detail = [summary.org, summary.branch, SUMMARY_COPY.count(summary.variable_count)].filter((part): part is string => part !== null && part !== '');
  return { title: summary.project ?? '', detail: detail.join(' · ') };
}

/** Rows as label plus names, with Other last: the Detected services section, as every surface lists it. */
function serviceRows(summary: SetupSummary): { readonly label: string; readonly names: readonly string[] }[] {
  return [...summary.services.map((row) => ({ label: row.label, names: row.names })), ...(summary.other.length > 0 ? [{ label: SUMMARY_COPY.other, names: summary.other }] : [])];
}

/**
 * The terminal table: the same layout as the card. One row per service with its variable count (the card opens a row
 * to show its names; `capy summary --json` lists them), then one row per deployment with its state.
 */
export function summaryLines(summary: SetupSummary): string[] {
  const { title, detail } = summaryHeader(summary);
  const rows = serviceRows(summary).map((row) => [row.label, SUMMARY_COPY.count(row.names.length)] as const);
  const deployments = summary.deployments.map((d) => [d.label, SUMMARY_COPY.state[d.state]] as const);
  const all = [...rows, ...deployments];
  const left = Math.max(0, ...all.map(([label]) => label.length));
  const right = Math.max(0, ...all.map(([, value]) => value.length));
  const line = ([label, value]: readonly [string, string]): string => `  ${label.padEnd(left)}  ${value.padStart(right)}`;
  const out: string[] = [SUMMARY_COPY.title, '', [title, detail].filter((part) => part !== '').join('  '), '', SUMMARY_COPY.services];
  out.push(...(rows.length === 0 ? [`  ${SUMMARY_COPY.noServices}`] : rows.map(line)));
  out.push('', SUMMARY_COPY.deployments);
  out.push(...(deployments.length === 0 ? [`  ${SUMMARY_COPY.noDeployments}`] : deployments.map(line)));
  return out;
}

const cell = (text: string): string => text.replace(/\|/g, '\\|');
const html = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/**
 * Text from the folder or the service (project, org and branch names) as plain inline markdown: one line, no HTML, and
 * markdown punctuation escaped, so a name can't open a tag, a link or emphasis.
 */
const inline = (text: string): string => html(text.replace(/[\r\n]+/g, ' ')).replace(/[\\`*_[\]{}()#+!|~]/g, '\\$&');

/** The agent's copy: markdown with the same two sections, written in chat as given. CAP-981: there is no summary file. */
export function summaryMarkdown(summary: SetupSummary): string {
  const { title, detail } = summaryHeader(summary);
  const head = [title !== '' ? `**${inline(title)}**` : '', inline(detail)].filter((part) => part !== '').join(' · ');
  const rows = serviceRows(summary);
  const services = rows.length === 0
    ? SUMMARY_COPY.noServices
    : [`| ${SUMMARY_COPY.serviceColumn} | ${SUMMARY_COPY.variablesColumn} |`, '| --- | --- |', ...rows.map((row) => `| ${cell(inline(row.label))} | ${SUMMARY_COPY.count(row.names.length)} |`)].join('\n');
  const deployments = summary.deployments.length === 0
    ? SUMMARY_COPY.noDeployments
    : [`| ${SUMMARY_COPY.deploymentColumn} | ${SUMMARY_COPY.stateColumn} |`, '| --- | --- |', ...summary.deployments.map((d) => `| ${cell(inline(d.label))} | ${SUMMARY_COPY.state[d.state]} |`)].join('\n');
  return [`### ${SUMMARY_COPY.title}`, head, `**${SUMMARY_COPY.services}**`, services, `**${SUMMARY_COPY.deployments}**`, deployments].join('\n\n');
}

