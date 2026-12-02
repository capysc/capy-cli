import { describe, expect, mock, test } from 'bun:test';
import { recordedSummary, servicesFromFindings, summaryLines, summaryMarkdown, type RecordedState } from '../../src/core/summary';
import { CATALOG, targetFor, type DiscoveredTarget } from '../../src/core/discovery/scan';
import { summaryOutcome } from '../../src/commands/summaryCommand';
import type { TargetConfig } from '../../src/deploy/adapter';
import type { KeepService } from '../../src/types/index';

const NAMES = ['STRIPE_SECRET_KEY', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'WORKOS_API_KEY', 'OPENAI_API_KEY', 'DATABASE_URL', 'APP_NAME', 'STRIPE_SECRET_KEY'];
/** keep.lock's services, as the agent's findings recorded them. */
const SERVICES: KeepService[] = [
  { id: 'stripe', label: 'Stripe', variables: ['NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'] },
  { id: 'workos', label: 'WorkOS', variables: ['WORKOS_API_KEY'] },
  { id: 'openai', label: 'OpenAI', variables: ['OPENAI_API_KEY'] },
];
const target = (kind: string, name = kind): TargetConfig => ({ name, kind, branch: 'main', vars: [], options: {} });
/** Platforms with no token found, unless `present` names them. */
const platform = (present: readonly string[] = []) => (p: DiscoveredTarget['target']): DiscoveredTarget => {
  const described = targetFor(p, { envIsSet: () => false, bin: 'capy' });
  return present.includes(p) && described.token !== undefined ? { ...described, token: { ...described.token, state: 'present' } } : described;
};
const state = (over: Partial<RecordedState> = {}): RecordedState => ({
  project: 'northwind', org: 'Doan 55512', branch: 'development', names: NAMES, services: SERVICES, targets: [target('vercel')], platform: platform(), ...over,
});

describe('the summary is the recorded state (keep.lock and .capy/deploy.json)', () => {
  const summary = recordedSummary(state());

  test('services are keep.lock\'s, in its order, each with the names it records; the rest is Other', () => {
    expect(summary.variable_count).toBe(6);
    expect(summary.services.map((s) => s.id)).toEqual(['stripe', 'workos', 'openai']);
    expect(summary.services[0]!.names).toEqual(['NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY']);
    expect(summary.other).toEqual(['APP_NAME', 'DATABASE_URL']);
  });

  test('deployments are deploy.json\'s targets, one row per kind; a saved token reads Connected', () => {
    expect(summary.deployments).toEqual([{ id: 'vercel', label: 'Vercel', state: 'needs_token', needs: platform()('vercel').needs }]);
    const both = recordedSummary(state({ targets: [target('vercel', 'prod'), target('vercel', 'staging'), target('cf-worker')], platform: platform(['vercel']) }));
    expect(both.deployments.map((d) => [d.id, d.label, d.state])).toEqual([['vercel', 'Vercel', 'connected'], ['cf-worker', 'Cloudflare', 'needs_token']]);
  });

  test('nothing recorded: every name is Other and no deployment is shown, never a guess', () => {
    const none = recordedSummary(state({ services: undefined, targets: [] }));
    expect(none.services).toEqual([]);
    expect(none.other).toEqual(['APP_NAME', 'DATABASE_URL', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'OPENAI_API_KEY', 'STRIPE_SECRET_KEY', 'WORKOS_API_KEY']);
    expect(none.deployments).toEqual([]);
  });

  test('a recorded name the project no longer has is left out, and a service left with none has no row', () => {
    const gone = recordedSummary(state({ names: ['STRIPE_SECRET_KEY'], services: [...SERVICES, { id: 'custom:Acme', label: 'Acme', variables: ['ACME_KEY'] }] }));
    expect(gone.services).toEqual([{ id: 'stripe', label: 'Stripe', names: ['STRIPE_SECRET_KEY'] }]);
  });

  test('a deploy kind this CLI does not know is left out, not guessed', () => {
    expect(recordedSummary(state({ targets: [target('fly')] })).deployments).toEqual([]);
  });

  test('no assets: no row carries a logo', () => {
    expect(JSON.stringify(summary)).not.toContain('logo');
  });
});

describe('Rule 1b: the summary follows the recorded fields, never a proxy', () => {
  test('renaming a service label, a target name or a variable that no service records leaves the rows alone', () => {
    const renamed = recordedSummary(state({
      services: SERVICES.map((s) => (s.id === 'stripe' ? { ...s, label: 'Payments' } : s)),
      targets: [target('vercel', 'my-stripe-site')],
    }));
    const base = recordedSummary(state());
    expect(renamed.services.map((s) => [s.id, s.names])).toEqual(base.services.map((s) => [s.id, s.names]));
    expect(renamed.deployments.map((d) => d.id)).toEqual(base.deployments.map((d) => d.id));
    // A name that looks like a service's is still Other unless keep.lock records it under that service.
    expect(recordedSummary(state({ names: [...NAMES, 'STRIPE_WEBHOOK_SECRET'] })).other).toContain('STRIPE_WEBHOOK_SECRET');
  });

  test('changing the recorded id or kind changes the row', () => {
    const moved = recordedSummary(state({
      services: [{ id: 'openai', label: 'Stripe', variables: ['STRIPE_SECRET_KEY'] }],
      targets: [target('dokploy', 'vercel')],
    }));
    expect(moved.services).toEqual([{ id: 'openai', label: 'Stripe', names: ['STRIPE_SECRET_KEY'] }]);
    expect(moved.deployments.map((d) => d.id)).toEqual(['dokploy']);
  });
});

describe('keep.lock\'s services from the agent\'s findings', () => {
  test('a finding names its catalog service by id: catalog order and label; the agent\'s own get a custom id', () => {
    const services = servicesFromFindings({ services: [
      { name: 'My OpenAI', service: 'openai', variables: ['OPENAI_API_KEY'], evidence: ['a.ts:1'] },
      { name: 'Payments thing', service: 'stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['b.ts:2'] },
      { name: 'Stripe', service: null, variables: ['APP_NAME'], evidence: ['c.ts:3'] },
    ] });
    // Catalog order: connectors first, then the rest, each in catalog order.
    const order = [...CATALOG.services.filter((s) => s.connector === true), ...CATALOG.services.filter((s) => s.connector !== true)].map((s) => s.id);
    expect(services.map((s) => s.id)).toEqual([...order.filter((id) => id === 'stripe' || id === 'openai'), 'custom:Stripe']);
    expect(services.find((s) => s.id === 'stripe')).toEqual({ id: 'stripe', label: 'Stripe', variables: ['STRIPE_SECRET_KEY'] });
    // An agent-named "Stripe" with no `service` is never the catalog's Stripe.
    expect(services.find((s) => s.id === 'custom:Stripe')).toEqual({ id: 'custom:Stripe', label: 'Stripe', variables: ['APP_NAME'] });
  });
});

describe('every copy of the summary', () => {
  const summary = recordedSummary(state());

  test('the terminal table: one row per service with its count, Other last, then deployments with their state', () => {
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

  test('markdown has the same sections, never a value and no link to a file', () => {
    const md = summaryMarkdown(summary);
    expect(md.startsWith('### Project Summary\n\n**northwind** · Doan 55512 · development · 6 variables')).toBe(true);
    expect(md).toContain('| Stripe | 2 variables |');
    expect(md).toContain('| Other | 2 variables |');
    expect(md).toContain('| Vercel | Needs a token |');
    expect(md).not.toContain('summary.md');
  });

  test('empty sections say so', () => {
    const empty = recordedSummary(state({ project: 'p', org: null, branch: 'main', names: [], services: undefined, targets: [] }));
    expect(summaryLines(empty)).toEqual(['Project Summary', '', 'p  main · 0 variables', '', 'Detected services', '  No variables yet.', '', 'Detected Deployment Targets', '  No deployment found.']);
  });

  test('project, org and branch names are escaped in the markdown', () => {
    const hostile = recordedSummary(state({ project: '<img src=x onerror=alert(1)> *proj*', org: 'A_corp & <b>', branch: 'feat/[x](y)\n# h', names: [], services: undefined, targets: [] }));
    expect(summaryMarkdown(hostile).split('\n')[2]).toBe('**&lt;img src=x onerror=alert\\(1\\)&gt; \\*proj\\*** · A\\_corp &amp; &lt;b&gt; · feat/\\[x\\]\\(y\\) \\# h · 0 variables');
  });
});

describe('capy summary', () => {
  test('a folder that is not set up refuses with the next step', async () => {
    const outcome = await summaryOutcome({ json: true }, { linked: async () => ({ activeBranch: null }), discovery: () => { throw new Error('no'); } });
    expect(outcome.kind).toBe('refusal');
    if (outcome.kind === 'refusal') expect(outcome.next_command).toBe('capy setup --json');
  });

  test('a linked folder shows its recorded services and targets; nothing recorded is all Other', async () => {
    const base = { linked: async () => ({ projectId: 'p1', projectName: 'northwind', activeBranch: 'development' }), envNames: () => NAMES, discovery: (): never => { throw new Error('no'); } };
    const recorded = await summaryOutcome({ json: true }, { ...base, recorded: () => ({ services: SERVICES, targets: [target('vercel')] }), platform: platform() });
    expect(recorded.kind === 'done' && recorded.summary.services.map((s) => s.id)).toEqual(['stripe', 'workos', 'openai']);
    expect(recorded.kind === 'done' && recorded.summary.deployments.map((d) => d.id)).toEqual(['vercel']);
    const none = await summaryOutcome({ json: true }, base);
    expect(none.kind === 'done' && [none.summary.services, none.summary.deployments, none.kept]).toEqual([[], [], false]);
  });

  test('--findings records the services they name in keep.lock, and the summary shows what was recorded', async () => {
    const recordServices = mock(async (_services: readonly KeepService[]): Promise<void> => undefined);
    const findings = JSON.stringify({ services: [{ name: 'Stripe', service: 'stripe', variables: ['STRIPE_SECRET_KEY'], evidence: ['pay.ts:3'] }], deployments: [] });
    const outcome = await summaryOutcome({ json: true, findings }, {
      linked: async () => ({ projectId: 'p1', projectName: 'northwind', activeBranch: 'development' }),
      envNames: () => NAMES,
      discovery: (): never => { throw new Error('no'); },
      readFindingsInput: (source) => source,
      writeFindings: () => null,
      recordServices,
    });
    expect(recordServices.mock.calls).toEqual([[[{ id: 'stripe', label: 'Stripe', variables: ['STRIPE_SECRET_KEY'] }]]]);
    expect(outcome.kind === 'done' && outcome.summary.services).toEqual([{ id: 'stripe', label: 'Stripe', names: ['STRIPE_SECRET_KEY'] }]);
  });
});
