import { describe, expect, test } from 'bun:test';
import { setupSummary, summaryLines, summaryMarkdown } from '../../src/core/summary';
import { CATALOG, type DiscoveredTarget } from '../../src/core/discovery/scan';
import { summaryOutcome } from '../../src/commands/summaryCommand';

const vercel: DiscoveredTarget = {
  target: 'vercel', label: 'Vercel', found: ['vercel.json'], environments: [], adapters: ['vercel'],
  token: { name: 'VERCEL_TOKEN', state: 'unknown', env: 'VERCEL_TOKEN', set: 'capy system set VERCEL_TOKEN' },
  needs: 'A Vercel access token, saved by an organization owner or admin.',
};

const NAMES = ['STRIPE_SECRET_KEY', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'WORKOS_API_KEY', 'OPENAI_API_KEY', 'DATABASE_URL', 'APP_NAME', 'STRIPE_SECRET_KEY'];

describe('setup summary (CAP-952)', () => {
  const summary = setupSummary({ project: 'northwind', org: 'Doan 55512', branch: 'development', names: NAMES, discovery: { infrastructure: [vercel] } });

  test('groups names by integration, connectors first, with Other last and every name once', () => {
    expect(summary.variable_count).toBe(6);
    expect(summary.variables.map((v) => v.id)).toEqual(['stripe', 'workos', 'openai']);
    expect(summary.variables[0]!.names).toEqual(['NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY']);
    expect(summary.other).toEqual(['APP_NAME', 'DATABASE_URL']);
  });

  test('logos are slugs from the catalog; an integration without a mark has none', () => {
    expect(summary.variables.find((v) => v.id === 'stripe')!.logo).toBe('stripe');
    expect(summary.variables.find((v) => v.id === 'workos')!.logo).toBeUndefined();
    expect(summary.deployments[0]).toEqual({ id: 'vercel', label: 'Vercel', logo: 'vercel', state: 'needs_token', needs: vercel.needs });
  });

  test('every logo slug is a plain simple-icons slug', () => {
    const slugs = [...CATALOG.services.map((s) => s.logo), ...Object.values(CATALOG.infrastructure).map((t) => t.logo)].filter((s) => s !== undefined);
    expect(slugs.length).toBeGreaterThan(30);
    for (const slug of slugs) expect(slug).toMatch(/^[a-z0-9]+$/);
  });

  test('a saved token reads Connected', () => {
    const connected = setupSummary({ project: 'p', org: null, branch: null, names: [], discovery: { infrastructure: [{ ...vercel, token: { ...vercel.token!, state: 'present' } }] } });
    expect(connected.deployments[0]!.state).toBe('connected');
  });

  test('the terminal table has the card layout: header, Variables rows, Other last, Deployments with state and need', () => {
    const lines = summaryLines(summary, 80);
    expect(lines[0]).toBe('northwind  Doan 55512 · development · 6 variables');
    expect(lines).toContain('Variables');
    expect(lines).toContain('Deployments');
    expect(lines.findIndex((l) => l.trim().startsWith('Other'))).toBeGreaterThan(lines.findIndex((l) => l.trim().startsWith('OpenAI')));
    expect(lines.some((l) => l.includes('Vercel') && l.includes('Needs a token'))).toBe(true);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
  });

  test('markdown has the same sections and never a value', () => {
    const md = summaryMarkdown(summary);
    expect(md.startsWith('**northwind** · Doan 55512 · development · 6 variables')).toBe(true);
    expect(md).toContain('| Stripe | `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` `STRIPE_SECRET_KEY` |');
    expect(md).toContain('| Other | `APP_NAME` `DATABASE_URL` |');
    expect(md).toContain('| Vercel | Needs a token. A Vercel access token');
  });

  test('empty sections say so', () => {
    const empty = setupSummary({ project: 'p', org: null, branch: 'main', names: [], discovery: { infrastructure: [] } });
    expect(summaryLines(empty)).toEqual(['p  main · 0 variables', '', 'Variables', '  No variables yet.', '', 'Deployments', '  No deployment found.']);
  });
});

describe('capy summary', () => {
  test('a folder that is not set up refuses with the next step', async () => {
    const outcome = await summaryOutcome({ json: true }, { linked: async () => ({ activeBranch: null }), discovery: () => { throw new Error('no'); } });
    expect(outcome.kind).toBe('refusal');
    if (outcome.kind === 'refusal') expect(outcome.next_command).toBe('capy setup --json');
  });

  test('a linked folder summarises its names and targets; discovery failing leaves Deployments empty', async () => {
    const outcome = await summaryOutcome({ json: true }, {
      linked: async () => ({ projectId: 'p1', projectName: 'northwind', activeBranch: 'development' }),
      envNames: () => ['STRIPE_SECRET_KEY'],
      discovery: () => { throw new Error('no'); },
    });
    expect(outcome.kind).toBe('done');
    if (outcome.kind === 'done') {
      expect(outcome.summary.variables.map((v) => v.id)).toEqual(['stripe']);
      expect(outcome.summary.deployments).toEqual([]);
    }
  });
});
