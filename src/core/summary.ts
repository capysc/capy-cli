/**
 * The setup summary (CAP-952, spec 3k §6.1): everything that is hooked up, in two sections, Detected services and
 * Deployments (Vincent: "Detected services", one collapsed row per service with its variable count). One object, built here, that every surface renders: the terminal table (`summaryLines`), the agent's
 * markdown (`summaryMarkdown`), and Keep's sealed summary turn and card.
 *
 * Names only, never a value, and no assets: each row is its id and label. Keep owns every mark and draws it from the
 * id. Pure: no I/O.
 */
import type { KeepService } from '../types/index';
import { CATALOG, type Catalog, type CatalogService, type DiscoveredTarget } from './discovery/scan';
import type { TargetConfig } from '../deploy/adapter';
import type { Findings } from './discovery/findings';

export interface SummaryIntegration {
  readonly id: string;
  readonly label: string;
  readonly names: readonly string[];
}

export type DeploymentState = 'connected' | 'needs_token';

export interface SummaryDeployment {
  /** The deploy adapter kind `.capy/deploy.json` records for the target (`vercel`, `cf-worker`, ...). */
  readonly id: DeployKind;
  readonly label: string;
  readonly state: DeploymentState;
  /** What connecting it needs, in the catalog's words (for the agent; the card shows the state only). */
  readonly needs: string;
}

export interface SetupSummary {
  readonly project: string | null;
  readonly org: string | null;
  readonly branch: string | null;
  readonly variable_count: number;
  /** keep.lock's services, in the order recorded, each with the project's names it holds. Shown collapsed: name and count. */
  readonly services: readonly SummaryIntegration[];
  /** Names no integration claims, sorted. */
  readonly other: readonly string[];
  readonly deployments: readonly SummaryDeployment[];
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
  /** After `capy summary` with no discovery kept yet: a prompt the person copies to an agent to run discovery. */
  rediscoverPrompt: (bin: string): string => `Run \`${bin} summary --json\` in this folder and follow its \`discover.instructions\`: read the codebase to work out which services it really uses, which of its variables belong to each, and where it deploys, then submit that so the summary shows it.`, // COPY-FLAG
  deploymentColumn: 'Deployment', // COPY-FLAG
  stateColumn: 'State', // COPY-FLAG
  serviceColumn: 'Service', // COPY-FLAG
  variablesColumn: 'Variables', // COPY-FLAG
} as const;

/** The deploy adapter kinds `.capy/deploy.json` records, and the platform each one deploys to. */
export const DEPLOY_KIND_PLATFORM = {
  vercel: 'vercel',
  dokploy: 'dokploy',
  'cf-worker': 'cloudflare',
  'cf-pages': 'cloudflare',
  'aws-ssm': 'aws-ssm',
} as const satisfies Readonly<Record<string, DiscoveredTarget['target']>>;
export type DeployKind = keyof typeof DEPLOY_KIND_PLATFORM;

/** The deploy kind a recorded target names, or null for one this CLI does not know (a newer CLI's). */
const deployKindOf = (kind: string): DeployKind | null => (Object.hasOwn(DEPLOY_KIND_PLATFORM, kind) ? kind as DeployKind : null);

/** What the summary is built from: the folder's recorded state, and nothing guessed. */
export interface RecordedState {
  readonly project: string | null;
  readonly org: string | null;
  readonly branch: string | null;
  /** The project's variable names (never values). */
  readonly names: readonly string[];
  /** keep.lock's `services`, or undefined when none are recorded yet (every name is then Other). */
  readonly services: readonly KeepService[] | undefined;
  /** `.capy/deploy.json`'s targets (none when the folder has no deploy targets). */
  readonly targets: readonly TargetConfig[];
  /** A platform's name, what connecting it needs, and whether its token is in the system store. */
  readonly platform: (platform: DiscoveredTarget['target']) => DiscoveredTarget;
}

/** A sorted copy (Node 18: no `toSorted`): the array is built here and sorted before anything else sees it. */
const sorted = (items: readonly string[]): string[] => Array.from(items).sort();

/**
 * The summary, from the recorded state only. Services are keep.lock's, each with the project names it records; names
 * no recorded service holds are Other. Deployments are `.capy/deploy.json`'s targets, one row per kind, with whether
 * the platform's token is there. Nothing is matched by name, pattern or label.
 */
export function recordedSummary(state: RecordedState): SetupSummary {
  const names = sorted([...new Set(state.names)]);
  const have = new Set(names);
  const services = (state.services ?? []).flatMap((service): SummaryIntegration[] => {
    const own = sorted((service.variables ?? []).filter((name) => have.has(name)));
    return own.length === 0 ? [] : [{ id: service.id, label: service.label, names: own }];
  });
  const claimed = new Set(services.flatMap((service) => service.names));
  const kinds = [...new Set(state.targets.flatMap((target) => {
    const kind = deployKindOf(target.kind);
    return kind === null ? [] : [kind];
  }))];
  const deployments = kinds.map((kind): SummaryDeployment => {
    const platform = state.platform(DEPLOY_KIND_PLATFORM[kind]);
    return { id: kind, label: platform.label, state: platform.token?.state === 'present' ? 'connected' : 'needs_token', needs: platform.needs };
  });
  return {
    project: state.project, org: state.org, branch: state.branch, variable_count: names.length,
    services, other: names.filter((name) => !claimed.has(name)), deployments,
  };
}

/**
 * CAP-971: keep.lock's `services` from the agent's findings. A row names its catalog service by `service` (its id,
 * checked against the catalog when the findings were read) and comes in catalog order with the catalog's label; any
 * other is the agent's own, under a `custom:` id that names no catalog service, in the agent's order. Each records the
 * project names it holds.
 */
export function servicesFromFindings(findings: Pick<Findings, 'services'>, catalog: Catalog = CATALOG): KeepService[] {
  const byService = new Map(findings.services.flatMap((found) => (found.service === null ? [] : [[found.service, found] as const])));
  const known = catalogOrder(catalog).flatMap((service): KeepService[] => {
    const found = byService.get(service.id);
    return found === undefined ? [] : [{ id: service.id, label: service.label, variables: sorted(found.variables) }];
  });
  const own = findings.services.flatMap((found): KeepService[] =>
    (found.service === null ? [{ id: `custom:${found.name}`, label: found.name, variables: sorted(found.variables) }] : []));
  return [...known, ...own];
}

/** Connectors first, then the rest of the catalog, in catalog order. */
function catalogOrder(catalog: Catalog): CatalogService[] {
  return [...catalog.services.filter((s) => s.connector === true), ...catalog.services.filter((s) => s.connector !== true)];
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

/** The agent's copy: markdown with the same two sections. Written in chat as given. */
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
