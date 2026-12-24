import { fixtureServiceCount } from './fixtureServices';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setupSummary, summaryLines, summaryMarkdown } from '../../src/core/summary';
import { mkdirSync, symlinkSync } from 'fs';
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
    expect(summary.services.map((v) => v.id)).toEqual(['stripe', 'workos', 'openai']);
    expect(summary.services[0]!.names).toEqual(['NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY']);
    expect(summary.other).toEqual(['APP_NAME', 'DATABASE_URL']);
  });

  test('logos are slugs from the catalog', () => {
    expect(summary.services.find((v) => v.id === 'stripe')!.logo).toBe('stripe');
    expect(summary.services.find((v) => v.id === 'workos')!.logo).toBe('workos');
    expect(summary.deployments[0]).toEqual({ id: 'vercel', label: 'Vercel', logo: 'vercel', state: 'needs_token', needs: vercel.needs });
  });

  test('every logo slug is a plain simple-icons slug', () => {
    const slugs = [...CATALOG.services.map((s) => s.logo), ...Object.values(CATALOG.infrastructure).map((t) => t.logo)].filter((s) => s !== undefined);
    expect(slugs.length).toBe(fixtureServiceCount + Object.keys(CATALOG.infrastructure).length);
    for (const slug of slugs) expect(slug).toMatch(/^[a-z0-9]+$/);
  });

  test('a saved token reads Connected', () => {
    const connected = setupSummary({ project: 'p', org: null, branch: null, names: [], discovery: { infrastructure: [{ ...vercel, token: { ...vercel.token!, state: 'present' } }] } });
    expect(connected.deployments[0]!.state).toBe('connected');
  });

  test('the terminal table has the card layout: one row per service with its count, Other last, then deployments with their state', () => {
    expect(summaryLines(summary)).toEqual([
      'Project Summary',
      '',
      'northwind  Doan 55512 · development · 6 variables',
      '',
      'Detected services',
      '  Stripe    2 variables',
      '  WorkOS     1 variable',
      '  OpenAI     1 variable',
      '  Other     2 variables',
      '',
      'Detected Deployment Targets',
      '  Vercel  Needs a token',
    ]);
  });

  test('markdown has the same sections and never a value', () => {
    const md = summaryMarkdown(summary);
    expect(md.startsWith('### Project Summary\n\n**northwind** · Doan 55512 · development · 6 variables')).toBe(true);
    expect(md).toContain('**Detected services**');
    expect(md).toContain('| Stripe | 2 variables |');
    expect(md).toContain('| Other | 2 variables |');
    expect(md).toContain('| Vercel | Needs a token |');
  });

  test('empty sections say so', () => {
    const empty = setupSummary({ project: 'p', org: null, branch: 'main', names: [], discovery: { infrastructure: [] } });
    expect(summaryLines(empty)).toEqual(['Project Summary', '', 'p  main · 0 variables', '', 'Detected services', '  No variables yet.', '', 'Detected Deployment Targets', '  No deployment found.']);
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
      // CAP-971: with no agent findings kept, nothing is grouped by the fixed scan.
      expect(outcome.summary.services).toEqual([]);
      expect(outcome.summary.other).toEqual(['STRIPE_SECRET_KEY']);
      expect(outcome.summary.deployments).toEqual([]);
    }
  });
});

describe('summary is presentation only (CAP-981)', () => {
  test('project, org and branch names are escaped: no HTML, emphasis, links or line breaks from a name', () => {
    const hostile = setupSummary({ project: '<img src=x onerror=alert(1)> *proj*', org: 'A_corp & <b>', branch: 'feat/[x](y)\n# h', names: [], discovery: { infrastructure: [] } });
    expect(summaryMarkdown(hostile).split('\n')[2]).toBe('**&lt;img src=x onerror=alert\\(1\\)&gt; \\*proj\\*** · A\\_corp &amp; &lt;b&gt; · feat/\\[x\\]\\(y\\) \\# h · 0 variables');
  });

  test('summary_display has no link to a file: there is no summary file', () => {
    const summary = setupSummary({ project: 'northwind', org: null, branch: 'main', names: ['STRIPE_SECRET_KEY'], discovery: { infrastructure: [] } });
    expect(summaryMarkdown(summary)).not.toContain('See full summary');
  });
});
