/**
 * Discovery is the agent's (CAP-971, spec 3k section 7a; Vincent, 2026-11-30: "DO NOT hardcode the discovery ...
 * discovery is a fuzzy task"). The fixed scan in `scan.ts` is only a set of suggestions. The agent reads the codebase,
 * works out which services the project really uses, which of its variables belong to each and where it deploys, and
 * submits that with `capy summary --findings`. The summary (CAP-952) is then built from the findings.
 *
 * Names and file paths only, never a value. All copy the agent reads about discovery lives here (`DISCOVERY_COPY`).
 * Pure: no I/O.
 */
import type { Discovery, DiscoveredTarget } from './scan';

export type DeploymentTarget = DiscoveredTarget['target'];
/** The launch targets (spec 3k decision 4). */
export const DEPLOYMENT_TARGETS: readonly DeploymentTarget[] = ['vercel', 'dokploy', 'cloudflare', 'aws-ssm'];

export interface FoundService {
  readonly name: string;
  readonly variables: readonly string[];
  readonly evidence: readonly string[];
}
export interface FoundDeployment {
  readonly target: DeploymentTarget;
  readonly evidence: readonly string[];
}
export interface Findings {
  readonly services: readonly FoundService[];
  readonly deployments: readonly FoundDeployment[];
}

/** What the CLI left out of the findings, so the agent can say so: names the project doesn't have, targets Capy can't deploy to. */
export interface FindingsIgnored {
  readonly variables: readonly string[];
  readonly targets: readonly string[];
}

const MAX_SERVICES = 100;
const MAX_LIST = 200;
const MAX_TEXT = 200;
const MAX_NAME = 60;

export const FINDINGS_SHAPE = '{"services": [{"name": "<service>", "variables": ["<NAME>"], "evidence": ["<file>:<line>"]}], "deployments": [{"target": "vercel|dokploy|cloudflare|aws-ssm", "evidence": ["<file>:<line>"]}]}';

export const DISCOVERY_COPY = {
  /** What the agent does with `discover` in setup's result, and with the "Run discovery again" prompt. */
  instructions: (bin: string): string => [
    'Discovery is yours to do.', // COPY-FLAG
    '`suggestions` is Capy\'s fixed scan of variable names, code reads, dependencies and deploy files: a starting point, not the answer. It can be wrong and it misses things.', // COPY-FLAG
    'Read this codebase yourself: where each client or SDK is set up, config files, deploy and CI files, Dockerfiles, READMEs. Work out which services the project really uses, which of its variables (`variables`) belong to each, and where it is deployed.', // COPY-FLAG
    'Never open a .env file and never read or print a value: names and file paths only.', // COPY-FLAG
    `Then run \`${bin} summary --findings - --json\` with your findings as JSON on stdin, in this shape: ${FINDINGS_SHAPE}.`, // COPY-FLAG
    'Give every service and deployment at least one `file:line` you read in `evidence`. A deployment `target` is one of vercel, dokploy, cloudflare or aws-ssm.', // COPY-FLAG
    'Then write that command\'s `summary_display` in your reply exactly as given, and tell the human anything it lists under `ignored`.', // COPY-FLAG
  ].join(' '),
  command: (bin: string): string => `${bin} summary --findings - --json`,
  invalid: (problem: string): string => `The findings were not used: ${problem} They must be JSON in this shape: ${FINDINGS_SHAPE}`, // COPY-FLAG
  unreadable: 'The findings could not be read. Pass a file path, `-` for stdin, or the JSON itself.', // COPY-FLAG
} as const;

/** The `discover` step setup's agent result carries in place of the summary. */
export function discoverStep(suggestions: Discovery, variables: readonly string[], bin: string): Readonly<Record<string, unknown>> {
  return {
    instructions: DISCOVERY_COPY.instructions(bin),
    command: DISCOVERY_COPY.command(bin),
    variables: [...new Set(variables)].sort(),
    suggestions,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneLine(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\r\n\t]+/g, ' ').trim();
  return text === '' || text.length > max ? undefined : text;
}

function strings(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LIST) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const text = oneLine(item, max);
    if (text === undefined) return undefined;
    out.push(text);
  }
  return [...new Set(out)];
}

export type ParsedFindings =
  | { readonly ok: true; readonly findings: Findings; readonly ignored: FindingsIgnored }
  | { readonly ok: false; readonly message: string };

/**
 * Checks the agent's findings against the project's variable names. A name the project doesn't have and a target
 * outside the launch targets are left out and listed in `ignored`; a name two services claim goes to the first.
 */
export function parseFindings(raw: unknown, projectNames: readonly string[]): ParsedFindings {
  const bad = (problem: string): ParsedFindings => ({ ok: false, message: DISCOVERY_COPY.invalid(problem) });
  if (!isRecord(raw)) return bad('it is not a JSON object.'); // COPY-FLAG
  const rawServices = raw.services ?? [];
  const rawDeployments = raw.deployments ?? [];
  if (!Array.isArray(rawServices) || rawServices.length > MAX_SERVICES) return bad('`services` is not a list.'); // COPY-FLAG
  if (!Array.isArray(rawDeployments) || rawDeployments.length > MAX_SERVICES) return bad('`deployments` is not a list.'); // COPY-FLAG
  const known = new Set(projectNames);
  const claimed = new Set<string>();
  const ignoredNames = new Set<string>();
  const services: FoundService[] = [];
  for (const [i, entry] of rawServices.entries()) {
    if (!isRecord(entry)) return bad(`services[${i}] is not an object.`); // COPY-FLAG
    const name = oneLine(entry.name, MAX_NAME);
    if (name === undefined) return bad(`services[${i}].name is missing or longer than ${MAX_NAME} characters.`); // COPY-FLAG
    const variables = strings(entry.variables ?? [], MAX_TEXT);
    if (variables === undefined) return bad(`services[${i}].variables is not a list of names.`); // COPY-FLAG
    const evidence = strings(entry.evidence, MAX_TEXT);
    if (evidence === undefined || evidence.length === 0) return bad(`services[${i}] ("${name}") has no evidence: give at least one file:line.`); // COPY-FLAG
    const own = variables.filter((v) => {
      if (!known.has(v)) { ignoredNames.add(v); return false; }
      if (claimed.has(v)) return false;
      claimed.add(v);
      return true;
    });
    const same = services.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
    if (same === -1) services.push({ name, variables: own, evidence });
    else services[same] = { ...services[same]!, variables: [...services[same]!.variables, ...own], evidence: [...new Set([...services[same]!.evidence, ...evidence])] };
  }
  const deployments: FoundDeployment[] = [];
  const ignoredTargets = new Set<string>();
  for (const [i, entry] of rawDeployments.entries()) {
    if (!isRecord(entry)) return bad(`deployments[${i}] is not an object.`); // COPY-FLAG
    const target = oneLine(entry.target, MAX_NAME);
    if (target === undefined) return bad(`deployments[${i}].target is missing.`); // COPY-FLAG
    const evidence = strings(entry.evidence, MAX_TEXT);
    if (evidence === undefined || evidence.length === 0) return bad(`deployments[${i}] ("${target}") has no evidence: give at least one file:line.`); // COPY-FLAG
    const id = DEPLOYMENT_TARGETS.find((t) => t === target.toLowerCase());
    if (id === undefined) { ignoredTargets.add(target); continue; }
    if (!deployments.some((d) => d.target === id)) deployments.push({ target: id, evidence });
  }
  return {
    ok: true,
    findings: { services, deployments },
    ignored: { variables: [...ignoredNames].sort(), targets: [...ignoredTargets] },
  };
}

/** The deployment targets the agent found, as the scan describes them, or as `make` does when the scan didn't see one. */
export function foundInfrastructure(findings: Findings, scanned: readonly DiscoveredTarget[], make: (target: DeploymentTarget) => DiscoveredTarget): DiscoveredTarget[] {
  return findings.deployments.map((d) => scanned.find((s) => s.target === d.target) ?? make(d.target));
}
