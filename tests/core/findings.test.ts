import './fixtureServices';
import { describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DISCOVERY_COPY, discoverStep, parseFindings, type Findings } from '../../src/core/discovery/findings';
import { readFindingsFile, writeFindingsFile } from '../../src/core/discoveryFile';
import { targetFor, type Discovery, type DiscoveredTarget } from '../../src/core/discovery/scan';
import { setupSummary } from '../../src/core/summary';
import { readFindingsInput, summaryOutcome, type SummaryDeps } from '../../src/commands/summaryCommand';
import { CapyError, ERROR_CODES } from '../../src/types/index';

const NAMES = ['STRIPE_SECRET_KEY', 'DATABASE_URL', 'REDIS_URL', 'APP_NAME', 'HALL_NUMBER'];
const SCAN: Discovery = { catalog_version: 4, services: [], unmapped: [], infrastructure: [], scanned: { files: 3, truncated: false, names_capped: false } };
const env = (set: readonly string[] = []) => ({ envIsSet: (name: string) => set.includes(name), bin: 'capy' });

describe('the agent\'s findings (CAP-971)', () => {
  test('findings are checked: a name the project does not have and a target Capy cannot deploy to are listed back, not shown', () => {
    const parsed = parseFindings({
      services: [
        { name: 'Stripe', variables: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'], evidence: ['src/billing.ts:4'] },
        { name: 'Storage (Private)', variables: ['DATABASE_URL'], evidence: ['src/db.ts:2'] },
      ],
      deployments: [{ target: 'Dokploy', evidence: ['README.md:12'] }, { target: 'render', evidence: ['render.yaml:1'] }],
    }, NAMES);
    expect(parsed).toEqual({
      ok: true,
      findings: {
        services: [
          { name: 'Stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['src/billing.ts:4'] },
          { name: 'Storage (Private)', variables: ['DATABASE_URL'], evidence: ['src/db.ts:2'] },
        ],
        deployments: [{ target: 'dokploy', evidence: ['README.md:12'] }],
      },
      ignored: { variables: ['STRIPE_WEBHOOK_SECRET'], targets: ['render'] },
    });
  });

  test('every service and deployment needs evidence, and the message says what to fix', () => {
    const parsed = parseFindings({ services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY'] }], deployments: [] }, NAMES);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain('services[0].evidence must list at least one `file:line`');
    expect(parseFindings({ services: [], deployments: [{ target: 'vercel', evidence: [] }] }, NAMES).ok).toBe(false);
    expect(parseFindings([], NAMES).ok).toBe(false);
  });

  test('anything but services and deployments is refused, so a typo or another JSON file is never kept as empty findings', () => {
    const typo = parseFindings({ service: [], deployments: [] }, NAMES);
    expect(typo.ok).toBe(false);
    if (!typo.ok) expect(typo.message).toContain('only `services` and `deployments` are read');
    expect(parseFindings({ name: 'my-app', version: '1.0.0', dependencies: {} }, NAMES).ok).toBe(false);
    expect(parseFindings(null, NAMES).ok).toBe(false);
  });

  test('only names and file:line are taken: something that may be a value, or markup, is refused and never echoed', () => {
    const value = parseFindings({ services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['sk_live_value'] }], deployments: [] }, NAMES);
    expect(value.ok).toBe(false);
    if (!value.ok) expect(value.message).not.toContain('sk_live_value');
    expect(parseFindings({ services: [{ name: '[x](http://e) <img src=x>', variables: [], evidence: ['a.ts:1'] }], deployments: [] }, NAMES).ok).toBe(false);
    expect(parseFindings({ services: [{ name: 'Stripe', variables: ['sk live 123=abc'], evidence: ['a.ts:1'] }], deployments: [] }, NAMES).ok).toBe(false);
    expect(parseFindings({ services: [{ name: 'other', variables: [], evidence: ['a.ts:1'] }], deployments: [] }, NAMES).ok).toBe(false);
  });

  test('GitHub\'s deployment records count as evidence for a target', () => {
    const parsed = parseFindings({ services: [], deployments: [{ target: 'vercel', evidence: ['github:deployments', 'app/page.tsx:4'] }] }, NAMES);
    expect(parsed.ok).toBe(true);
    expect(parseFindings({ services: [], deployments: [{ target: 'vercel', evidence: ['github:anything'] }] }, NAMES).ok).toBe(false);
  });

  test('duplicate deployments keep every piece of evidence', () => {
    const parsed = parseFindings({ services: [], deployments: [{ target: 'vercel', evidence: ['vercel.json:1'] }, { target: 'Vercel', evidence: ['.github/workflows/deploy.yml:9'] }] }, NAMES);
    if (!parsed.ok) throw new Error('expected ok');
    expect(parsed.findings.deployments).toEqual([{ target: 'vercel', evidence: ['vercel.json:1', '.github/workflows/deploy.yml:9'] }]);
  });

  test('a name two services claim is refused: a variable belongs to one service at most', () => {
    const parsed = parseFindings({ services: [
      { name: 'Redis', variables: ['REDIS_URL'], evidence: ['a.ts:1'] },
      { name: 'Upstash', variables: ['REDIS_URL'], evidence: ['b.ts:1'] },
    ], deployments: [] }, NAMES);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain('REDIS_URL is in services[1] and in an earlier service');
  });

  test('the summary is the agent\'s: catalog services get their label and logo, others keep the agent\'s name, the rest is Other', () => {
    const findings: Findings = {
      services: [
        { name: 'Museum', variables: ['HALL_NUMBER'], evidence: ['src/video.ts:3'] },
        { name: 'stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['src/billing.ts:4'] },
        { name: 'Nothing here', variables: [], evidence: ['x.ts:1'] },
      ],
      deployments: [],
    };
    const summary = setupSummary({ project: 'web', org: null, branch: 'dev', names: NAMES, discovery: { infrastructure: [] }, findings });
    expect(summary.services).toEqual([
      { id: 'stripe', label: 'Stripe', logo: 'stripe', names: ['STRIPE_SECRET_KEY'] },
      { id: 'museum', label: 'Museum', names: ['HALL_NUMBER'] },
    ]);
    expect(summary.other).toEqual(['APP_NAME', 'DATABASE_URL', 'REDIS_URL']);
  });

  test('the discovery step carries the instructions, the command, the names and the scan as suggestions', () => {
    const step = discoverStep(SCAN, ['B', 'A', 'B'], 'capy-staging summary --findings - --json');
    expect(step).toEqual({ instructions: DISCOVERY_COPY.instructions('capy-staging summary --findings - --json'), command: 'capy-staging summary --findings - --json', variables: ['A', 'B'], suggestions: SCAN });
    expect(String(step.instructions)).toContain('a starting point, not the answer');
    expect(String(step.instructions)).toContain('Never open a .env file');
    // Vincent, 2026-12-01: deploy targets come from CI and infrastructure as code too.
    expect(String(step.instructions)).toContain('read the CI workflows (`.github/workflows`');
    expect(String(step.instructions)).toContain('Terraform provider blocks, Pulumi, CDK');
    expect(String(step.instructions)).toContain('repos/<owner>/<repo>/deployments');
    // CAP-936: what the Set up step left out is left out of the discovery too.
    const deploymentsOnly = DISCOVERY_COPY.instructions('c', { services: false, deployments: true });
    expect(deploymentsOnly).toContain('Leave `services` empty');
    expect(deploymentsOnly).not.toContain('which services the project really uses');
  });

  test('a target the agent found that the scan did not still gets its state and what it needs', () => {
    expect(targetFor('dokploy', env(['DOKPLOY_API_KEY']))).toMatchObject({ target: 'dokploy', label: 'Dokploy', found: [], token: { state: 'present' } });
    expect(targetFor('cloudflare', env()).token).toBeUndefined();
  });
});

describe('.capy/discovery.json', () => {
  test('findings are kept and read back, checked against the names the project has now', () => {
    const root = mkdtempSync(join(tmpdir(), 'capy-findings-'));
    try {
      const findings: Findings = { services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY', 'APP_NAME'], evidence: ['a.ts:1'] }], deployments: [{ target: 'vercel', evidence: ['vercel.json:1'] }] };
      const path = writeFindingsFile(root, findings);
      expect(path).toBe(join(root, '.capy', 'discovery.json'));
      expect(JSON.parse(readFileSync(path!, 'utf-8')).version).toBe(1);
      expect(readFindingsFile(root, ['STRIPE_SECRET_KEY'])).toEqual({ services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['a.ts:1'] }], deployments: [{ target: 'vercel', evidence: ['vercel.json:1'] }] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('no file means no findings', () => {
    expect(readFindingsFile(join(tmpdir(), 'capy-no-such-folder'), [])).toBeUndefined();
  });
});

describe('capy summary --findings (CAP-971)', () => {
  const base = (extra: Partial<SummaryDeps> = {}): { deps: SummaryDeps; kept: readonly (readonly [Findings])[] } => {
    const writeFindings = mock((_findings: Findings) => '/x/.capy/discovery.json');
    return {
      kept: writeFindings.mock.calls,
      deps: {
        linked: async () => ({ projectId: 'p1', projectName: 'web', activeBranch: 'dev' }),
        envNames: () => NAMES,
        discovery: () => SCAN,
        writeFindings,
        readFindings: () => undefined,
        target: (t): DiscoveredTarget => targetFor(t, env()),
        ...extra,
      },
    };
  };

  test('the agent\'s findings become the summary and are kept; its deployments are the summary\'s', async () => {
    const { deps, kept } = base({ readFindingsInput: () => JSON.stringify({ services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['a.ts:1'] }], deployments: [{ target: 'dokploy', evidence: ['README.md:3'] }] }) });
    const outcome = await summaryOutcome({ json: true, findings: '-' }, deps);
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect(kept).toHaveLength(1);
    expect(outcome.summary.services.map((s) => s.label)).toEqual(['Stripe']);
    expect(outcome.summary.deployments).toMatchObject([{ id: 'dokploy', state: 'needs_token' }]);
    expect(outcome.ignored).toEqual({ variables: [], targets: [] });
    expect(outcome.discover).toBeUndefined();
  });

  test('CAP-981: findings record their services per variable (connect writer); a summary without findings records none', async () => {
    const recordServices = mock(async (_found: unknown): Promise<string | undefined> => undefined);
    const given = base({ recordServices, readFindingsInput: () => JSON.stringify({ services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['a.ts:1'] }], deployments: [] }) });
    await summaryOutcome({ json: true, findings: '-' }, given.deps);
    expect(recordServices.mock.calls).toEqual([[new Map([['STRIPE_SECRET_KEY', { id: 'stripe', label: 'Stripe', logo: 'stripe', known: true }]])]]);
    await summaryOutcome({ json: false }, base({ recordServices }).deps);
    expect(recordServices).toHaveBeenCalledTimes(1);
    const failing = await summaryOutcome({ json: true, findings: '-' }, { ...given.deps, recordServices: async () => { throw new Error('offline'); } });
    expect(failing).toMatchObject({ kind: 'done', servicesNotRecorded: 'SERVICE_ERROR' });
    const refused = await summaryOutcome({ json: true, findings: '-' }, { ...given.deps, recordServices: async () => 'SECRETS_STALE_BASE' });
    expect(refused).toMatchObject({ kind: 'done', servicesNotRecorded: 'SECRETS_STALE_BASE' });
    const recorded = await summaryOutcome({ json: true, findings: '-' }, given.deps);
    expect(recorded.kind === 'done' && recorded.servicesNotRecorded).toBeUndefined();
  });

  test('CAP-979: a summary from findings adds its deployments to deploy.json as minimal targets; a failure is said', async () => {
    const recordDeployTargets = mock(async (_kinds: readonly string[], _branch: string) => undefined);
    const given = base({ recordDeployTargets, readFindingsInput: () => JSON.stringify({ services: [], deployments: [{ target: 'dokploy', evidence: ['README.md:3'] }, { target: 'cloudflare', evidence: ['wrangler.toml:1'] }] }) });
    const outcome = await summaryOutcome({ json: true, findings: '-' }, given.deps);
    expect(recordDeployTargets.mock.calls).toEqual([[['dokploy', 'cloudflare'], 'dev']]);
    expect(outcome.kind === 'done' && outcome.failures).toBeFalsy();
    await summaryOutcome({ json: false }, base({ recordDeployTargets }).deps);
    expect(recordDeployTargets).toHaveBeenCalledTimes(1);
    const failing = await summaryOutcome({ json: true, findings: '-' }, { ...given.deps, recordDeployTargets: async () => { throw new CapyError('no write', ERROR_CODES.PERMISSION_DENIED); } });
    expect(failing).toMatchObject({ kind: 'done', failures: { deploy_targets: { ok: false, code: ERROR_CODES.PERMISSION_DENIED, next_command: 'capy summary --json' } } });
  });

  test('CAP-980: a failed services record comes back as a step failure with its recovery; signed out says sign in first', async () => {
    const given = base({ readFindingsInput: () => JSON.stringify({ services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['a.ts:1'] }], deployments: [] }) });
    const signedOut = await summaryOutcome({ json: true, findings: '-' }, { ...given.deps, recordServices: async () => 'session_ended' });
    expect(signedOut).toMatchObject({ kind: 'done', failures: { services: { ok: false, code: 'AUTH_FAILED', next_command: 'capy pair --json && capy summary --json' } } });
    const offline = await summaryOutcome({ json: true, findings: '-' }, { ...given.deps, recordServices: async () => 'SERVICE_ERROR' });
    expect(offline).toMatchObject({ kind: 'done', failures: { services: { code: 'SERVICE_ERROR', next_command: 'capy summary --json' } } });
  });

  test('CAP-980: a Keep conversation that could not be ended is said, never dropped; none open is not a failure', async () => {
    const given = base({ readFindingsInput: () => JSON.stringify({ services: [], deployments: [] }) });
    const failed = await summaryOutcome({ json: true, findings: '-' }, { ...given.deps, endConversation: async () => { throw new Error('lease lost'); } });
    expect(failed).toMatchObject({ kind: 'done', failures: { conversation: { ok: false, code: ERROR_CODES.CONVERSATION_END_NOT_SENT } } });
    const none = await summaryOutcome({ json: true, findings: '-' }, { ...given.deps, endConversation: async () => null });
    expect(none.kind === 'done' && none.failures?.conversation).toBeFalsy();
  });

  test('CAP-980: unreadable .env names, scan or kept findings are a scan_incomplete failure, not "nothing found"', async () => {
    const unreadable = () => { throw new CapyError('Failed to read .env file', ERROR_CODES.PERMISSION_DENIED); };
    for (const extra of [{ envNames: unreadable }, { discovery: unreadable }, { readFindings: unreadable }] as Partial<SummaryDeps>[]) {
      const outcome = await summaryOutcome({ json: false }, base(extra).deps);
      expect(outcome).toMatchObject({ kind: 'done', failures: { scan: { ok: false, code: ERROR_CODES.PERMISSION_DENIED } } });
    }
    const fine = await summaryOutcome({ json: false }, base().deps);
    expect(fine.kind === 'done' && fine.failures).toBeFalsy();
  });

  test('CAP-976: a service outside the catalog gets an id of lowercase words joined by dashes', async () => {
    const recordServices = mock(async (_found: unknown): Promise<string | undefined> => undefined);
    const given = base({ recordServices, readFindingsInput: () => JSON.stringify({ services: [{ name: 'Visitor Map', variables: ['STRIPE_SECRET_KEY'], evidence: ['a.ts:1'] }], deployments: [] }) });
    await summaryOutcome({ json: true, findings: '-' }, given.deps);
    expect(recordServices.mock.calls).toEqual([[new Map([['STRIPE_SECRET_KEY', { id: 'visitor-map', label: 'Visitor Map', known: false }]])]]);
  });

  test('findings that cannot be used refuse with what to fix and the command to run again', async () => {
    const { deps } = base({ readFindingsInput: () => 'not json' });
    const outcome = await summaryOutcome({ json: true, findings: '-' }, deps);
    expect(outcome).toMatchObject({ kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, next_command: 'capy summary --findings - --json' });
  });

  test('without findings kept, an agent gets only the discovery step: the fixed scan is never the summary', async () => {
    const { deps } = base({ discovery: () => ({ ...SCAN, infrastructure: [targetFor('vercel', env())] }) });
    const outcome = await summaryOutcome({ json: true }, deps);
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect(outcome.kept).toBe(false);
    expect(outcome.summary.services).toEqual([]);
    expect(outcome.summary.deployments).toEqual([]);
  });

  test('a file that is not a regular file is refused, never read', async () => {
    const { deps } = base({ readFindingsInput });
    const outcome = await summaryOutcome({ json: true, findings: '/dev/null' }, deps);
    expect(outcome).toMatchObject({ kind: 'refusal', message: DISCOVERY_COPY.tooBig });
  });

  test('findings that cannot be kept are still the summary, and the result says they were not kept', async () => {
    const { deps } = base({ readFindingsInput: () => '{"services": [], "deployments": []}', writeFindings: () => null });
    const outcome = await summaryOutcome({ json: true, findings: '-' }, deps);
    expect(outcome).toMatchObject({ kind: 'done', findingsPath: null });
  });

  test('without --findings, the kept findings are the summary and the discovery step is handed back', async () => {
    const { deps } = base({ readFindings: () => ({ services: [{ name: 'Redis', variables: ['REDIS_URL'], evidence: ['a.ts:1'] }], deployments: [] }) });
    const outcome = await summaryOutcome({ json: true }, deps);
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect(outcome.summary.services.map((s) => s.label)).toEqual(['Redis']);
    expect(outcome.discover).toMatchObject({ command: 'capy summary --findings - --json', suggestions: SCAN });
  });
});
