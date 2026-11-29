/**
 * The setup summary (CAP-952, spec 3k §6.1): everything that is hooked up, in two sections, Detected services and
 * Deployments (Vincent: "Detected services", one collapsed row per service with its variable count). One object, built here, that every surface renders: the terminal table (`summaryLines`), the agent's
 * markdown (`summaryMarkdown`), and Keep's sealed summary turn and card (which draw the logo from the slug).
 *
 * Names only, never a value. Logos are simple-icons slugs from the catalog: Keep vendors the marks, and a row without
 * a slug shows its initial. Pure: no I/O.
 */
import { CATALOG, serviceFor, type Catalog, type Discovery, type DiscoveredTarget } from './discovery/scan';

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
}

export const SUMMARY_COPY = {
  services: 'Detected services', // COPY-FLAG
  deployments: 'Deployments', // COPY-FLAG
  other: 'Other', // COPY-FLAG
  noServices: 'No variables yet.', // COPY-FLAG
  noDeployments: 'No deployment found.', // COPY-FLAG
  state: { connected: 'Connected', needs_token: 'Needs a token' } as Readonly<Record<DeploymentState, string>>, // COPY-FLAG
  count: (n: number): string => `${n} ${n === 1 ? 'variable' : 'variables'}`, // COPY-FLAG
} as const;

export function setupSummary(input: SummaryInput, catalog: Catalog = CATALOG): SetupSummary {
  const names = [...new Set(input.names)].sort();
  const byService = new Map<string, string[]>();
  const other: string[] = [];
  for (const name of names) {
    const service = input.groupServices === false ? undefined : serviceFor(name, catalog);
    if (service === undefined) other.push(name);
    else byService.set(service.id, [...(byService.get(service.id) ?? []), name]);
  }
  const ordered = [...catalog.services.filter((s) => s.connector === true), ...catalog.services.filter((s) => s.connector !== true)];
  const services = ordered.flatMap((service) => {
    const found = byService.get(service.id);
    return found === undefined ? [] : [{ id: service.id, label: service.label, ...(service.logo !== undefined ? { logo: service.logo } : {}), names: found }];
  });
  const deployments = input.discovery.infrastructure.map((target): SummaryDeployment => {
    const logo = catalog.infrastructure[target.target]?.logo;
    return {
      id: target.target,
      label: target.label,
      ...(logo !== undefined ? { logo } : {}),
      state: target.token?.state === 'present' ? 'connected' : 'needs_token',
      needs: target.needs,
    };
  });
  return { project: input.project, org: input.org, branch: input.branch, variable_count: names.length, services, other, deployments };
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
  const out: string[] = [[title, detail].filter((part) => part !== '').join('  '), '', SUMMARY_COPY.services];
  out.push(...(rows.length === 0 ? [`  ${SUMMARY_COPY.noServices}`] : rows.map(line)));
  out.push('', SUMMARY_COPY.deployments);
  out.push(...(deployments.length === 0 ? [`  ${SUMMARY_COPY.noDeployments}`] : deployments.map(line)));
  return out;
}

const cell = (text: string): string => text.replace(/\|/g, '\\|');

/** The agent's copy: markdown with the same two sections, for a client that renders neither the card nor Keep. */
export function summaryMarkdown(summary: SetupSummary): string {
  const { title, detail } = summaryHeader(summary);
  const head = [title !== '' ? `**${cell(title)}**` : '', cell(detail)].filter((part) => part !== '').join(' · ');
  const rows = serviceRows(summary);
  const services = rows.length === 0
    ? SUMMARY_COPY.noServices
    : ['| Service | Variables |', '| --- | --- |', ...rows.map((row) => `| ${cell(row.label)} | ${SUMMARY_COPY.count(row.names.length)} |`)].join('\n'); // COPY-FLAG
  const deployments = summary.deployments.length === 0
    ? SUMMARY_COPY.noDeployments
    : ['| Deployment | State |', '| --- | --- |', ...summary.deployments.map((d) => `| ${cell(d.label)} | ${SUMMARY_COPY.state[d.state]} |`)].join('\n'); // COPY-FLAG
  return [head, `**${SUMMARY_COPY.services}**`, services, `**${SUMMARY_COPY.deployments}**`, deployments].join('\n\n');
}
