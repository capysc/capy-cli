/**
 * The setup summary (CAP-952, spec 3k §6.1): everything that is hooked up, in two sections, Variables and
 * Deployments. One object, built here, that every surface renders: the terminal table (`summaryLines`), the agent's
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
  /** What connecting it needs, in the catalog's words. */
  readonly needs: string;
}

export interface SetupSummary {
  readonly project: string | null;
  readonly org: string | null;
  readonly branch: string | null;
  readonly variable_count: number;
  /** One row per integration the catalog knows, connectors first, then in catalog order. */
  readonly variables: readonly SummaryIntegration[];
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
}

export const SUMMARY_COPY = {
  variables: 'Variables', // COPY-FLAG
  deployments: 'Deployments', // COPY-FLAG
  other: 'Other', // COPY-FLAG
  noVariables: 'No variables yet.', // COPY-FLAG
  noDeployments: 'No deployment found.', // COPY-FLAG
  state: { connected: 'Connected', needs_token: 'Needs a token' } as Readonly<Record<DeploymentState, string>>, // COPY-FLAG
  count: (n: number): string => `${n} ${n === 1 ? 'variable' : 'variables'}`, // COPY-FLAG
} as const;

export function setupSummary(input: SummaryInput, catalog: Catalog = CATALOG): SetupSummary {
  const names = [...new Set(input.names)].sort();
  const byService = new Map<string, string[]>();
  const other: string[] = [];
  for (const name of names) {
    const service = serviceFor(name, catalog);
    if (service === undefined) other.push(name);
    else byService.set(service.id, [...(byService.get(service.id) ?? []), name]);
  }
  const ordered = [...catalog.services.filter((s) => s.connector === true), ...catalog.services.filter((s) => s.connector !== true)];
  const variables = ordered.flatMap((service) => {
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
  return { project: input.project, org: input.org, branch: input.branch, variable_count: names.length, variables, other, deployments };
}

/** The muted line under the project name: organization, branch and count, whichever are known. */
export function summaryHeader(summary: SetupSummary): { readonly title: string; readonly detail: string } {
  const detail = [summary.org, summary.branch, SUMMARY_COPY.count(summary.variable_count)].filter((part): part is string => part !== null && part !== '');
  return { title: summary.project ?? '', detail: detail.join(' · ') };
}

/** Rows as label plus names, with Other last: the Variables section, as every surface lists it. */
function variableRows(summary: SetupSummary): { readonly label: string; readonly names: readonly string[] }[] {
  return [...summary.variables.map((row) => ({ label: row.label, names: row.names })), ...(summary.other.length > 0 ? [{ label: SUMMARY_COPY.other, names: summary.other }] : [])];
}

/** Words packed into lines no wider than `width` (a word longer than that gets a line of its own). */
function wrap(words: readonly string[], width: number, gap = '  '): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (line === '') line = word;
    else if (line.length + gap.length + word.length <= width) line = `${line}${gap}${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

/** The terminal table: the same layout as the card, one row per integration, names wrapped beside the label. */
export function summaryLines(summary: SetupSummary, width = 100): string[] {
  const { title, detail } = summaryHeader(summary);
  const rows = variableRows(summary);
  const labelWidth = Math.max(0, ...rows.map((r) => r.label.length), ...summary.deployments.map((d) => d.label.length));
  const pad = (text: string): string => `  ${text.padEnd(labelWidth)}  `;
  const indent = ' '.repeat(labelWidth + 4);
  const nameWidth = Math.max(20, width - indent.length);
  const out: string[] = [[title, detail].filter((part) => part !== '').join('  '), '', SUMMARY_COPY.variables];
  if (rows.length === 0) out.push(`  ${SUMMARY_COPY.noVariables}`);
  for (const row of rows) {
    wrap(row.names, nameWidth).forEach((line, i) => out.push(`${i === 0 ? pad(row.label) : indent}${line}`));
  }
  out.push('', SUMMARY_COPY.deployments);
  if (summary.deployments.length === 0) out.push(`  ${SUMMARY_COPY.noDeployments}`);
  for (const deployment of summary.deployments) {
    out.push(`${pad(deployment.label)}${SUMMARY_COPY.state[deployment.state]}`);
    wrap(deployment.needs.split(' '), nameWidth, ' ').forEach((line) => out.push(`${indent}${line}`));
  }
  return out;
}

const cell = (text: string): string => text.replace(/\|/g, '\\|');

/** The agent's copy: markdown with the same two sections, for a client that renders neither the card nor Keep. */
export function summaryMarkdown(summary: SetupSummary): string {
  const { title, detail } = summaryHeader(summary);
  const head = [title !== '' ? `**${cell(title)}**` : '', cell(detail)].filter((part) => part !== '').join(' · ');
  const rows = variableRows(summary);
  const variables = rows.length === 0
    ? SUMMARY_COPY.noVariables
    : ['| Integration | Variables |', '| --- | --- |', ...rows.map((row) => `| ${cell(row.label)} | ${row.names.map((n) => `\`${n}\``).join(' ')} |`)].join('\n'); // COPY-FLAG
  const deployments = summary.deployments.length === 0
    ? SUMMARY_COPY.noDeployments
    : ['| Deployment | State |', '| --- | --- |', ...summary.deployments.map((d) => `| ${cell(d.label)} | ${SUMMARY_COPY.state[d.state]}. ${cell(d.needs)} |`)].join('\n'); // COPY-FLAG
  return [head, `**${SUMMARY_COPY.variables}**`, variables, `**${SUMMARY_COPY.deployments}**`, deployments].join('\n\n');
}
