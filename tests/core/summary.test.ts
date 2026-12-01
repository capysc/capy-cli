import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setupSummary, summaryDocument, summaryIconFiles, summaryLines, summaryMarkdown } from '../../src/core/summary';
import { mkdirSync, symlinkSync } from 'fs';
import { fsSummaryDeps, iconSvg, initialSvg, writeSummaryFile } from '../../src/core/summaryFile';
import { SERVICE_MARKS } from '../../src/core/serviceMarks';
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
    expect(slugs.length).toBeGreaterThan(30);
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

describe('full summary file (CAP-952, .capy/summary.md)', () => {
  const summary = setupSummary({ project: 'northwind', org: 'Doan 55512', branch: 'development', names: NAMES, discovery: { infrastructure: [vercel] } });

  test('the same header and sections: collapsed service rows with counts that open to the names, then deployments', () => {
    const doc = summaryDocument(summary, SERVICE_MARKS);
    expect(doc.startsWith('# Project Summary\n\n**northwind** · Doan 55512 · development · 6 variables\n\n## Detected services\n')).toBe(true);
    expect(doc).toContain('<details>\n<summary><img src="icons/stripe.svg" width="16" height="16" alt="">&nbsp;<b>Stripe</b> · 2 variables</summary>\n\n- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`\n- `STRIPE_SECRET_KEY`\n\n</details>');
    // A service without a mark shows its initial, Other a dot, and Other comes last.
    expect(doc).toContain('<summary><img src="icons/workos.svg" width="16" height="16" alt="">&nbsp;<b>WorkOS</b> · 1 variable</summary>');
    expect(doc).toContain('<img src="icons/initial-dot.svg" width="16" height="16" alt="">&nbsp;<b>Other</b> · 2 variables');
    expect(doc.indexOf('<b>Other</b> · 2 variables')).toBeGreaterThan(doc.indexOf('<b>OpenAI</b>'));
    expect(doc).toContain('## Detected Deployment Targets\n\n| Deployment | State |\n| --- | --- |\n| <img src="icons/vercel.svg" width="16" height="16" alt="">&nbsp;Vercel | Needs a token |');
  });

  test('it ends with a prompt to copy to an agent to run discovery again, naming this build\'s command', () => {
    expect(summaryDocument(summary, SERVICE_MARKS).endsWith('```text\nRun `capy summary --json` in this folder and follow its `discover.instructions`: read the codebase to work out which services it really uses, which of its variables belong to each, and where it deploys, then submit that so .capy/summary.md shows it.\n```\n')).toBe(true);
    expect(summaryDocument(summary, SERVICE_MARKS, undefined, 'capy-staging')).toContain('Run `capy-staging summary --json`');
  });

  test('a generated time dates the file under its header', () => {
    expect(summaryDocument(summary, SERVICE_MARKS, '2026-11-29T21:25:00Z')).toContain('6 variables\n\n<sub>Generated 2026-11-29T21:25:00Z</sub>\n\n## Detected services');
  });

  test('an empty folder says so in each section', () => {
    const doc = summaryDocument(setupSummary({ project: null, org: null, branch: null, names: [], discovery: { infrastructure: [] } }), SERVICE_MARKS);
    expect(doc.startsWith('# Project Summary\n\n0 variables\n\n## Detected services\n\nNo variables yet.\n\n## Detected Deployment Targets\n\nNo deployment found.\n\n## Run discovery again\n')).toBe(true);
  });

  test('summary_display links the full file only when there is one', () => {
    expect(summaryMarkdown(summary)).not.toContain('See full summary');
    expect(summaryMarkdown(summary, '/a b/.capy/summary.md').endsWith('[See full summary](</a b/.capy/summary.md>)')).toBe(true);
  });

  test('writes the file and exactly the icons it links, under .capy/', () => {
    const root = mkdtempSync(join(tmpdir(), 'capy-summary-'));
    try {
      const path = writeSummaryFile(root, summary);
      expect(path).toBe(join(root, '.capy', 'summary.md'));
      const doc = readFileSync(path!, 'utf-8');
      expect(doc).toMatch(/\n<sub>Generated \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z<\/sub>\n/);
      expect(doc.replace(/<sub>Generated [^<]+<\/sub>\n\n/, '')).toBe(summaryDocument(summary, SERVICE_MARKS));
      // Renamed into place: no temp file is left beside it.
      expect(readdirSync(join(root, '.capy')).sort()).toEqual(['icons', 'summary.md']);
      expect(readdirSync(join(root, '.capy', 'icons')).sort()).toEqual(summaryIconFiles(summary, SERVICE_MARKS));
      expect(readFileSync(join(root, '.capy', 'icons', 'stripe.svg'), 'utf-8')).toBe(iconSvg(SERVICE_MARKS.stripe!));
      expect(readFileSync(join(root, '.capy', 'icons', 'initial-dot.svg'), 'utf-8')).toBe(initialSvg('dot'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a folder that cannot be written gets no file and no throw', () => {
    expect(writeSummaryFile('/x', summary, { ...fsSummaryDeps, mkdir: () => { throw new Error('EROFS'); } })).toBeNull();
  });

  const inTemp = (run: (root: string) => void): void => {
    const root = mkdtempSync(join(tmpdir(), 'capy-summary-'));
    try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
  };

  test('a rename that fails leaves no temp file behind', () => inTemp((root) => {
    mkdirSync(join(root, '.capy', 'summary.md'), { recursive: true });
    expect(writeSummaryFile(root, summary)).toBeNull();
    expect(readdirSync(join(root, '.capy')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  }));

  test('a rewrite removes logos the summary no longer links', () => inTemp((root) => {
    writeSummaryFile(root, summary);
    const fewer = setupSummary({ project: 'northwind', org: null, branch: null, names: ['OPENAI_API_KEY'], discovery: { infrastructure: [] } });
    writeSummaryFile(root, fewer);
    expect(readdirSync(join(root, '.capy', 'icons')).sort()).toEqual(['openai.svg']);
  }));

  test('a linked .capy or icons folder is never written through', () => inTemp((root) => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(join(root, 'a'));
    symlinkSync(elsewhere, join(root, 'a', '.capy'));
    expect(writeSummaryFile(join(root, 'a'), summary)).toBeNull();
    mkdirSync(join(root, 'b', '.capy'), { recursive: true });
    symlinkSync(elsewhere, join(root, 'b', '.capy', 'icons'));
    expect(writeSummaryFile(join(root, 'b'), summary)).toBeNull();
    expect(readdirSync(elsewhere)).toEqual([]);
  }));

  test('project, org and branch names are escaped: no HTML, emphasis, links or line breaks from a name', () => {
    const hostile = setupSummary({ project: '<img src=x onerror=alert(1)> *proj*', org: 'A_corp & <b>', branch: 'feat/[x](y)\n# h', names: [], discovery: { infrastructure: [] } });
    const doc = summaryDocument(hostile, SERVICE_MARKS);
    expect(doc.split('\n')[2]).toBe('**&lt;img src=x onerror=alert\\(1\\)&gt; \\*proj\\*** · A\\_corp &amp; &lt;b&gt; · feat/\\[x\\]\\(y\\) \\# h · 0 variables');
    expect(doc).not.toContain('<b>A');
    expect(doc).toContain('A\\_corp &amp; &lt;b&gt; · feat/\\[x\\]\\(y\\) \\# h · 0 variables');
    expect(summaryMarkdown(hostile).split('\n')[2]).toBe('**&lt;img src=x onerror=alert\\(1\\)&gt; \\*proj\\*** · A\\_corp &amp; &lt;b&gt; · feat/\\[x\\]\\(y\\) \\# h · 0 variables');
  });

  test('names keep their underscores: a code span, never emphasis', () => {
    const doc = summaryDocument(setupSummary({ project: 'p', org: null, branch: null, names: ['__FOO__', '_X_'], discovery: { infrastructure: [] } }), SERVICE_MARKS);
    expect(doc).toContain('- `_X_`\n- `__FOO__`');
  });

  test('a Windows path links with forward slashes, which markdown does not read as escapes', () => {
    expect(summaryMarkdown(summary, 'C:\\Users\\me\\app\\.capy\\summary.md').endsWith('[See full summary](<C:/Users/me/app/.capy/summary.md>)')).toBe(true);
  });

  test('capy summary writes the file for a linked folder, and nothing for a folder that is not set up', async () => {
    const writes: unknown[] = [];
    const writeSummary = (s: unknown) => { writes.push(s); return '/w/.capy/summary.md'; };
    const refused = await summaryOutcome({ json: true }, { linked: async () => ({ activeBranch: null }), discovery: () => ({ infrastructure: [] }) as never, writeSummary });
    expect(refused.kind).toBe('refusal');
    expect(writes).toEqual([]);
    const done = await summaryOutcome({ json: false }, { linked: async () => ({ projectId: 'p1', projectName: 'northwind', activeBranch: 'main' }), envNames: () => ['STRIPE_SECRET_KEY'], discovery: () => ({ infrastructure: [] }) as never, writeSummary });
    expect(done.kind === 'done' && done.path).toBe('/w/.capy/summary.md');
    expect(writes).toHaveLength(1);
  });

  test('every vendored mark is a catalog slug, so Keep and the file draw the same logos', () => {
    const slugs = new Set([...CATALOG.services.map((s) => s.logo), ...Object.values(CATALOG.infrastructure).map((t) => t.logo)]);
    for (const slug of Object.keys(SERVICE_MARKS)) expect(slugs.has(slug)).toBe(true);
  });
});
