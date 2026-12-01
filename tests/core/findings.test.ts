import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DISCOVERY_COPY, discoverStep, parseFindings, type Findings } from '../../src/core/discovery/findings';
import { readFindingsFile, writeFindingsFile } from '../../src/core/discoveryFile';
import { targetFor, type Discovery, type DiscoveredTarget } from '../../src/core/discovery/scan';
import { setupSummary } from '../../src/core/summary';
import { summaryOutcome, type SummaryDeps } from '../../src/commands/summaryCommand';
import { ERROR_CODES } from '../../src/types/index';

const NAMES = ['STRIPE_SECRET_KEY', 'DATABASE_URL', 'REDIS_URL', 'APP_NAME', 'MUX_TOKEN_ID'];
const SCAN: Discovery = { catalog_version: 4, services: [], unmapped: [], infrastructure: [], scanned: { files: 3, truncated: false, names_capped: false } };
const env = (set: readonly string[] = []) => ({ envIsSet: (name: string) => set.includes(name), bin: 'capy' });

describe('the agent\'s findings (CAP-971)', () => {
  test('findings are checked: a name the project does not have and a target Capy cannot deploy to are listed back, not shown', () => {
    const parsed = parseFindings({
      services: [
        { name: 'Stripe', variables: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'], evidence: ['src/billing.ts:4'] },
        { name: 'Postgres (Neon)', variables: ['DATABASE_URL'], evidence: ['src/db.ts:2'] },
      ],
      deployments: [{ target: 'Dokploy', evidence: ['README.md:12'] }, { target: 'render', evidence: ['render.yaml:1'] }],
    }, NAMES);
    expect(parsed).toEqual({
      ok: true,
      findings: {
        services: [
          { name: 'Stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['src/billing.ts:4'] },
          { name: 'Postgres (Neon)', variables: ['DATABASE_URL'], evidence: ['src/db.ts:2'] },
        ],
        deployments: [{ target: 'dokploy', evidence: ['README.md:12'] }],
      },
      ignored: { variables: ['STRIPE_WEBHOOK_SECRET'], targets: ['render'] },
    });
  });

  test('every service and deployment needs evidence, and the message says what to fix', () => {
    const parsed = parseFindings({ services: [{ name: 'Stripe', variables: ['STRIPE_SECRET_KEY'] }] }, NAMES);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain('services[0] ("Stripe") has no evidence');
    expect(parseFindings({ deployments: [{ target: 'vercel', evidence: [] }] }, NAMES).ok).toBe(false);
    expect(parseFindings([], NAMES).ok).toBe(false);
  });

  test('a name two services claim goes to the first', () => {
    const parsed = parseFindings({ services: [
      { name: 'Redis', variables: ['REDIS_URL'], evidence: ['a.ts:1'] },
      { name: 'Upstash', variables: ['REDIS_URL'], evidence: ['b.ts:1'] },
    ] }, NAMES);
    if (!parsed.ok) throw new Error('expected ok');
    expect(parsed.findings.services.map((s) => s.variables)).toEqual([['REDIS_URL'], []]);
  });

  test('the summary is the agent\'s: catalog services get their label and logo, others keep the agent\'s name, the rest is Other', () => {
    const findings: Findings = {
      services: [
        { name: 'Mux', variables: ['MUX_TOKEN_ID'], evidence: ['src/video.ts:3'] },
        { name: 'stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['src/billing.ts:4'] },
        { name: 'Nothing here', variables: [], evidence: ['x.ts:1'] },
      ],
      deployments: [],
    };
    const summary = setupSummary({ project: 'web', org: null, branch: 'dev', names: NAMES, discovery: { infrastructure: [] }, findings });
    expect(summary.services).toEqual([
      { id: 'stripe', label: 'Stripe', logo: 'stripe', names: ['STRIPE_SECRET_KEY'] },
      { id: 'mux', label: 'Mux', names: ['MUX_TOKEN_ID'] },
    ]);
    expect(summary.other).toEqual(['APP_NAME', 'DATABASE_URL', 'REDIS_URL']);
  });

  test('the discovery step carries the instructions, the command, the names and the scan as suggestions', () => {
    const step = discoverStep(SCAN, ['B', 'A', 'B'], 'capy-staging');
    expect(step).toEqual({ instructions: DISCOVERY_COPY.instructions('capy-staging'), command: 'capy-staging summary --findings - --json', variables: ['A', 'B'], suggestions: SCAN });
    expect(String(step.instructions)).toContain('a starting point, not the answer');
    expect(String(step.instructions)).toContain('Never open a .env file');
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
  const base = (extra: Partial<SummaryDeps> = {}): { deps: SummaryDeps; kept: Findings[] } => {
    const kept: Findings[] = [];
    return {
      kept,
      deps: {
        linked: async () => ({ projectId: 'p1', projectName: 'web', activeBranch: 'dev' }),
        envNames: () => NAMES,
        discovery: () => SCAN,
        writeFindings: (f) => { kept.push(f); return '/x/.capy/discovery.json'; },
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

  test('findings that cannot be used refuse with what to fix and the command to run again', async () => {
    const { deps } = base({ readFindingsInput: () => 'not json' });
    const outcome = await summaryOutcome({ json: true, findings: '-' }, deps);
    expect(outcome).toMatchObject({ kind: 'refusal', code: ERROR_CODES.DISCOVERY_FINDINGS_INVALID, next_command: 'capy summary --findings - --json' });
  });

  test('without --findings, the kept findings are the summary and the discovery step is handed back', async () => {
    const { deps } = base({ readFindings: () => ({ services: [{ name: 'Redis', variables: ['REDIS_URL'], evidence: ['a.ts:1'] }], deployments: [] }) });
    const outcome = await summaryOutcome({ json: true }, deps);
    if (outcome.kind !== 'done') throw new Error('expected done');
    expect(outcome.summary.services.map((s) => s.label)).toEqual(['Redis']);
    expect(outcome.discover).toMatchObject({ command: 'capy summary --findings - --json', suggestions: SCAN });
  });
});
