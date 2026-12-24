/// <reference lib="es2023.array" />
/**
 * Discovery is the agent's (CAP-971, spec 3k section 7a; Vincent, 2026-11-30: "DO NOT hardcode the discovery ...
 * discovery is a fuzzy task"). The fixed scan in `scan.ts` is only a set of suggestions. The agent reads the codebase,
 * works out which services the project really uses, which of its variables belong to each and where it deploys, and
 * submits that with `capy summary --findings`. The summary (CAP-952) is then built from the findings.
 *
 * Names and file paths only, never a value: every string the agent sends has a fixed shape, so a value pasted by
 * mistake is refused, never kept or shown. All copy the agent reads about discovery lives here (`DISCOVERY_COPY`).
 * Pure: no I/O.
 */
import type { Discovery, DiscoveredTarget } from './scan';
import { launchTargets } from './targets';

export type DeploymentTarget = DiscoveredTarget['target'];
/** The launch targets (spec 3k decision 4). */
export const DEPLOYMENT_TARGETS: readonly DeploymentTarget[] = launchTargets;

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

/** What the Set up step asked to look for (CAP-936): the agent reports only those parts. */
export interface DiscoveryScope {
  readonly services: boolean;
  readonly deployments: boolean;
}

export const MAX_SERVICES = 100;
export const MAX_LIST = 200;
export const MAX_NAME = 60;
const MAX_EVIDENCE = 200;

/** A service name: words, digits and a little punctuation. No markup, no control characters. */
const SERVICE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} .&+()/'-]*$/u;
/** A variable name as a .env holds it. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** `file:line` (or `file:line-line`): a path with no control characters, then a line number; or `github:deployments`. */
const EVIDENCE = /^(?:[^\u0000-\u001f\u007f]+:\d+(-\d+)?|github:deployments)$/;
/** The name the summary gives names no service claims. */
const OTHER = 'other';

export const FINDINGS_SHAPE = '{"services": [{"name": "<service>", "variables": ["<NAME>"], "evidence": ["<file>:<line>"]}], "deployments": [{"target": "' + DEPLOYMENT_TARGETS.join('|') + '", "evidence": ["<file>:<line>"]}]}';

export const DISCOVERY_COPY = {
  /** What the agent does with `discover` in setup's result and in `capy summary --json`. */
  instructions: (command: string, scope: DiscoveryScope = { services: true, deployments: true }): string => [
    'Discovery is yours to do.',
    'Optional research for an unfamiliar provider is available through capy kb and capy kb ID. Check gaps against current sources. Only project evidence belongs in findings.', // COPY-FLAG
    '`suggestions` is Capy\'s fixed scan of variable names, code reads, dependencies and deploy files: a starting point, not the answer. It can be wrong and it misses things.', // COPY-FLAG
    `Read this codebase yourself: where each client or SDK is set up, config files, deploy and CI files, Dockerfiles, READMEs. Work out ${[
      ...(scope.services ? ['which services the project really uses and which of its variables (`variables`) belong to each'] : []),
      ...(scope.deployments ? ['where it is deployed'] : []),
    ].join(', and ')}.`, // COPY-FLAG
    ...(scope.deployments ? ['For where it is deployed, read the CI workflows (`.github/workflows` and the like: deploy steps such as `vercel deploy`, `wrangler-action`, `flyctl`, `aws-actions`, and the secrets they use) and any infrastructure as code or platform file (Terraform provider blocks, Pulumi, CDK, SST, CloudFormation or SAM, Kubernetes or Helm, Docker Compose, fly.toml, netlify.toml, render.yaml, railway.json). A target often has no file of its own, so also look at code comments, .gitignore entries (such as `.vercel`), dependencies and variable names. When the repository is on GitHub and `gh` works, `gh api repos/<owner>/<repo>/deployments` shows who deploys it (`vercel[bot]` is Vercel); give `github:deployments` as that evidence.'] : []), // COPY-FLAG
    'Never open a .env file and never read or print a value: names and file paths only.', // COPY-FLAG
    `Then run \`${command}\` with your findings as JSON on stdin, in this shape: ${FINDINGS_SHAPE}.`, // COPY-FLAG
    ...(scope.services ? [] : ['Leave `services` empty: the human chose not to look for services.']), // COPY-FLAG
    ...(scope.deployments ? [] : ['Leave `deployments` empty: the human chose not to look for deployments.']), // COPY-FLAG
    'Each variable belongs to one service at most. When a service is one of the suggestions, use its `provider` as the name, so it gets its logo. Give every service and deployment at least one `file:line` you read in `evidence`. A deployment `target` is one of ' + DEPLOYMENT_TARGETS.slice(0, -1).join(', ') + ' or ' + DEPLOYMENT_TARGETS.at(-1) + '.', // COPY-FLAG
    ...(scope.services ? ['Capy records each variable\'s service in keep.lock itself, as that variable\'s connector with source `discovery`, from these findings only. Never write keep.lock yourself.'] : []), // COPY-FLAG
    ...(scope.deployments ? ['That command also adds each deployment to `.capy/deploy.json` as a minimal target (its platform, repo and branch), never changing a target already there. It is filled in later by connecting the platform (`capy deploy dokploy --discover` or `capy deploy vercel --discover`) or by configuring it with `capy deploy`.'] : []), // COPY-FLAG
    'Then write that command\'s `summary_display` in your reply exactly as given, and tell the human anything it lists under `ignored`.', // COPY-FLAG
  ].join(' '),
  command: (bin: string): string => `${bin} summary --findings - --json`,
  /** CAP-969: Keep's working line while the agent runs discovery (the conversation's Summary step under way). */
  working: 'Agent is helping Capy better understand your project', // COPY-FLAG
  invalid: (problem: string): string => `The findings were not used: ${problem} Fix that and run the command again, with JSON in this shape: ${FINDINGS_SHAPE}`, // COPY-FLAG
  unreadable: 'The findings could not be read as JSON. Pipe them in on stdin with `-`, or pass a file path or the JSON itself.', // COPY-FLAG
  noStdin: 'Nothing was piped in for `--findings -`. Pipe the findings in on stdin, or pass a file path or the JSON itself.', // COPY-FLAG
  tooBig: 'The findings must be a regular file of at most 1 MB.', // COPY-FLAG
  notKept: 'The findings could not be saved in .capy/discovery.json, so a later summary will not show them.', // COPY-FLAG
  /** `capy summary` at a terminal with no findings kept yet. */
  none: 'No discovery yet: every variable is under Other. Ask your agent to run discovery with this prompt:', // COPY-FLAG
  problems: {
    notObject: 'it is not a JSON object.', // COPY-FLAG
    keys: (keys: readonly string[]): string => `it has ${keys.map((k) => `\`${k}\``).join(', ')}, and only \`services\` and \`deployments\` are read.`, // COPY-FLAG
    list: (key: string, max: number): string => `\`${key}\` must be a list of at most ${max} entries.`, // COPY-FLAG
    entry: (at: string): string => `${at} is not an object.`, // COPY-FLAG
    name: (at: string): string => `${at}.name must be a service name of at most ${MAX_NAME} characters: letters, digits, spaces and . & + ( ) / ' -.`, // COPY-FLAG
    other: (at: string): string => `${at}.name cannot be "Other": the summary keeps that for names no service claims.`, // COPY-FLAG
    variables: (at: string): string => `${at}.variables must be a list of at most ${MAX_LIST} variable names, never values.`, // COPY-FLAG
    evidence: (at: string): string => `${at}.evidence must list at least one \`file:line\` you read (at most ${MAX_LIST}).`, // COPY-FLAG
    target: (at: string): string => `${at}.target must be a deployment target name.`, // COPY-FLAG
    claimed: (name: string, at: string): string => `${name} is in ${at} and in an earlier service: a variable belongs to one service at most.`, // COPY-FLAG
  },
} as const;

/** The `discover` step setup's agent result, and `capy summary --json` without findings, carry. */
export function discoverStep(suggestions: Discovery, variables: readonly string[], command: string, scope?: DiscoveryScope): Readonly<Record<string, unknown>> {
  return {
    instructions: DISCOVERY_COPY.instructions(command, scope),
    command,
    variables: [...new Set(variables)].toSorted(),
    suggestions,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A list of strings that each fit `shape`, without repeats; undefined when it is not one. */
function strings(value: unknown, shape: RegExp, max: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LIST) return undefined;
  return [...value].every(item => typeof item === 'string' && item.length <= max && shape.test(item))
    ? [...new Set<string>(value)] : undefined;
}

export type ParsedFindings =
  | { readonly ok: true; readonly findings: Findings; readonly ignored: FindingsIgnored }
  | { readonly ok: false; readonly message: string };

/**
 * Checks the agent's findings against the project's variable names. A name the project doesn't have and a target
 * outside the launch targets are left out and listed in `ignored`. Anything that is not a name or a `file:line`, and a
 * variable two services claim, is refused with what to fix, so nothing that might be a value is kept or shown.
 */
export function parseFindings(raw: unknown, projectNames: readonly string[]): ParsedFindings {
  const P = DISCOVERY_COPY.problems;
  const bad = (problem: string): ParsedFindings => ({ ok: false, message: DISCOVERY_COPY.invalid(problem) });
  if (!isRecord(raw)) return bad(P.notObject);
  const extra = Object.keys(raw).filter((key) => key !== 'services' && key !== 'deployments' && key !== 'version' && key !== 'found_at');
  if (extra.length > 0 || !Object.hasOwn(raw, 'services') || !Object.hasOwn(raw, 'deployments')) return bad(P.keys(Object.keys(raw)));
  if (!Array.isArray(raw.services) || raw.services.length > MAX_SERVICES) return bad(P.list('services', MAX_SERVICES));
  if (!Array.isArray(raw.deployments) || raw.deployments.length > MAX_SERVICES) return bad(P.list('deployments', MAX_SERVICES));
  const known = new Set(projectNames);
  const serviceRows: readonly unknown[] = raw.services;
  const deploymentRows: readonly unknown[] = raw.deployments;
  // Both recursions are bounded by MAX_SERVICES. Preserve first error and input order.
  function readServices(i: number, services: readonly FoundService[], ignored: readonly string[]): ParsedFindings {
    if (i === serviceRows.length) return readDeployments(0, services, ignored, [], []);
    const entry = serviceRows[i];
    const at = `services[${i}]`;
    if (!isRecord(entry)) return bad(P.entry(at));
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (name === '' || name.length > MAX_NAME || !SERVICE_NAME.test(name)) return bad(P.name(at));
    if (name.toLowerCase() === OTHER) return bad(P.other(at));
    const variables = strings(entry.variables, VARIABLE_NAME, MAX_NAME * 2);
    if (variables === undefined) return bad(P.variables(at));
    const evidence = strings(entry.evidence, EVIDENCE, MAX_EVIDENCE);
    if (evidence === undefined || evidence.length === 0) return bad(P.evidence(at));
    const same = services.find(s => s.name.toLowerCase() === name.toLowerCase());
    const own = variables.filter(v => known.has(v));
    const claimed = new Set(services.flatMap(s => s === same ? [] : s.variables));
    const conflict = own.find(v => claimed.has(v));
    if (conflict !== undefined) return bad(P.claimed(conflict, at));
    const next = same === undefined ? [...services, { name, variables: own, evidence }]
      : services.map(s => s === same ? { ...s, variables: [...new Set([...s.variables, ...own])], evidence: [...new Set([...s.evidence, ...evidence])] } : s);
    return readServices(i + 1, next, [...ignored, ...variables.filter(v => !known.has(v))]);
  }
  function readDeployments(i: number, services: readonly FoundService[], ignoredNames: readonly string[],
    deployments: readonly FoundDeployment[], ignoredTargets: readonly string[]): ParsedFindings {
    if (i === deploymentRows.length) return {
      ok: true,
      findings: { services, deployments },
      ignored: { variables: [...new Set(ignoredNames)].toSorted(), targets: [...new Set(ignoredTargets)] },
    };
    const entry = deploymentRows[i];
    const at = `deployments[${i}]`;
    if (!isRecord(entry)) return bad(P.entry(at));
    const target = typeof entry.target === 'string' ? entry.target.trim() : '';
    if (target === '' || target.length > MAX_NAME || !SERVICE_NAME.test(target)) return bad(P.target(at));
    const evidence = strings(entry.evidence, EVIDENCE, MAX_EVIDENCE);
    if (evidence === undefined || evidence.length === 0) return bad(P.evidence(at));
    const id = DEPLOYMENT_TARGETS.find((t) => t === target.toLowerCase());
    if (id === undefined) return readDeployments(i + 1, services, ignoredNames, deployments, [...ignoredTargets, target]);
    const next = deployments.some(d => d.target === id)
      ? deployments.map(d => d.target === id ? { target: id, evidence: [...new Set([...d.evidence, ...evidence])] } : d)
      : [...deployments, { target: id, evidence }];
    return readDeployments(i + 1, services, ignoredNames, next, ignoredTargets);
  }
  return readServices(0, [], []);
}

/** The deployment targets the agent found, as the scan describes them, or as `make` does when the scan didn't see one. */
export function foundInfrastructure(findings: Findings, scanned: readonly DiscoveredTarget[], make: (target: DeploymentTarget) => DiscoveredTarget): DiscoveredTarget[] {
  return findings.deployments.map((d) => scanned.find((s) => s.target === d.target) ?? make(d.target));
}
