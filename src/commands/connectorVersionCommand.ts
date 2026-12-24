import { approvedPolicy } from '../portable/transportPolicy';
import { inlineDefinitionStep } from './inlineDefinitionStep';
import { runnerContract, runnerCoverage } from '../portable/coverage';
import { selectionOf } from '../portable/configuration';
import { writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { activeConnectorDeployment } from '../config/connectorDeployment';
import { ConversationRun, conversationUrl, openConversation } from '../conversation/engine';
import { presentFlow } from '../connectors/presentFlow';
import { createIntent, registry, verifyFolders, validId } from '../connectors/draftRegistry';
import { parsePortable } from '../portable/definition';
import { packDirectory, readFixtures, exerciseSource } from '../portable/package';
import schema from '../portable/connector.schema.json';
import bundleSchema from '../portable/bundle.schema.json';
import { location } from './connectorLocation';
import { realConversationDeps } from './setupConversation';

const codes = {
  PLAN_REQUIRED: 'Use a validated Add or Edit plan for provider access. Unplanned single server-secret Add supports manual entry and Use Existing only.',
  UNSUPPORTED_CONFIGURATION: 'Standalone configuration needs separate authority and is unavailable in this release.',
  UNSUPPORTED_ROTATION: 'Portable rotation needs separate authority and is unavailable in this release.',
  GUIDED_POLICY_UNAVAILABLE: 'The installed policy lacks a trusted page for this package. Use manual entry or Use Existing for a single server-secret Add.',
  RUNNER_UNAVAILABLE: 'Check the installed connector release, approved mappings and required tools.',
  INVALID_VARIABLES: 'Check the selected fields, variable names and mode.',
  CONVERSATION_NOT_OPENED: 'Restart the request and open the new Keep link before its deadline.',
  LOGIN_CASE_REQUIRED: 'Exercise discover with phase login and the exact HTTPS challenge URL string.',
  EXERCISE_FAILED: 'Check synthetic cases, coverage, digest and handler outputs.',
  INVALID_DEFINITION: 'Check the v2 directory, implementation coverage and spec digest.',
  DEPLOYMENT_REQUIRED: 'Configure a matching API and Keep origin.',
  CHECKOUT_REQUIRED: 'Check the draft and the checkout for every selected project.',
  APPROVAL_UNAVAILABLE: 'Check the paired device and active Keep conversations.',
  DEFINITION_UNAVAILABLE: 'Check the approved version, permissions and digest in Connections.',
  DECLINED: 'Approval declined.',
  FILE_UNAVAILABLE: 'Choose an unused JSON path.',
} as const;
const fail = (code: keyof typeof codes): never => {
  throw new Error(code);
};
type Folder = Readonly<{ org: string; owner: string; project_id: string; branch: string }>;
type Options = Readonly<{
  checkout?: readonly string[];
  plan?: string;
  action?: import('../portable/flowContract').PlanAction;
  planEvents?: boolean;
  planAgentFd?: string;
  directory: string;
  createConnector?: string;
  alternative?: readonly string[];
  hash: string;
  definitionVersion: string;
  out?: string;
  json?: boolean;
}>;
const validHash = (hash: string) => /^[a-f0-9]{64}$/.test(hash);
const readDir = (dir: string) => {
  try {
    return packDirectory(dir);
  } catch {
    return fail('INVALID_DEFINITION');
  }
};
async function scoped(id: string, opts: Pick<Options, 'checkout' | 'hash'>, inspect: (path: string) => Promise<Folder>) {
  const deployment = activeConnectorDeployment();
  const origin = deployment.api;
  if (!validId(id) || !validHash(opts.hash)) return fail('INVALID_DEFINITION');
  const { auth, binding } = await location(origin, true, true);
  const scope = { org: binding.organization, owner: binding.owner };
  const token = await auth.getValidToken();
  if (!token) return fail('CHECKOUT_REQUIRED');
  const draft = await registry(deployment, scope, token.access_token).get(id);
  const folders = await Promise.all((opts.checkout ?? [process.cwd()]).map(inspect));
  if (
    verifyFolders(scope, folders, draft.bindings).length ||
    !folders.some((f) => f.project_id === binding.project && f.branch === binding.branch)
  )
    return fail('CHECKOUT_REQUIRED');
  const findVersion = async (version: number) => {
    const current = await location(origin, true);
    if (Object.entries(binding).some(([key, v]) => current.binding[key as keyof typeof binding] !== v))
      return fail('CHECKOUT_REQUIRED');
    const fresh = await current.auth.getValidToken();
    if (!fresh || !Number.isSafeInteger(version) || version < 1) return fail('DEFINITION_UNAVAILABLE');
    const response = await fetch(
      origin +
        '/orgs/' +
        encodeURIComponent(scope.org) +
        '/connector-definitions/' +
        encodeURIComponent(id) +
        '/' +
        version,
      {
        headers: { Authorization: 'Bearer ' + fresh.access_token },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      },
    );
    if (response.status === 404 && (await response.json() as { readonly code?: string })?.code === 'SPEC_NOT_FOUND')
      return null;
    if (!response.ok) return fail('DEFINITION_UNAVAILABLE');
    const data = (await response.json()) as Readonly<{
      id: string;
      version: number;
      org_id: string;
      hash: string;
      artifact: string;
      specText: string;
      configuration?: unknown;
      configuration_revision?: unknown;
      capability_digest?: unknown;
    }>;
    const checked = parsePortable(data.artifact, data.specText);
    if (
      data.org_id !== scope.org ||
      data.id !== id ||
      data.version !== version ||
      checked.spec.version !== version ||
      data.hash !== opts.hash ||
      checked.hash !== opts.hash ||
      !approvedPolicy(checked.spec, data.capability_digest) ||
      (draft.service_id
        ? checked.spec.service !== draft.service_id
        : checked.spec.label !== draft.service_name)
    )
      return fail('DEFINITION_UNAVAILABLE');
    return {
      ...checked,
      selection: () =>
        selectionOf(
          { id, organization: scope.org, release: checked },
          data.configuration_revision,
          data.configuration,
        ),
    };
  };
  const download = async (version: number) => (await findVersion(version)) ?? fail('DEFINITION_UNAVAILABLE');
  return { draft, binding, download, findVersion, deployment };
}

type Context = Awaited<ReturnType<typeof scoped>>;
function packageProposal(draft: Context['draft'], opts: Pick<Options, 'hash' | 'directory'>) {
  const release = readDir(opts.directory);
  const { artifact, specText, hash, spec } = release;
  if (
    hash !== opts.hash ||
    (draft.service_id ? spec.service !== draft.service_id : spec.label !== draft.service_name)
  )
    return fail('INVALID_DEFINITION');
  const proposal = {
    id: draft.id,
    revision: draft.intent_revision,
    bindings: draft.bindings,
    artifact,
    specText,
    hash,
  };
  return { release, proposal };
}

type ReviewFlow = Pick<ConversationRun, 'state' | 'nextNumber' | 'send' | 'next' | 'update'>;
export const definitionStep = { id: 'definition', name: 'Create a connector' } as const;

// This step never opens or closes a conversation. Its caller owns the parent flow.
export async function reviewVersion(
  run: ReviewFlow, deadline: number, proposal: ReturnType<typeof packageProposal>['proposal'],
  inline?: Readonly<{
    use: Readonly<{ mode: 'add' | 'edit'; organization: string; project: string; branch: string; return_to_picker?: true }>;
    fingerprint: string;
    upcoming: readonly Readonly<{ id: string; name: string }>[];
  }>,
) {
  const effect = run.state.writeRequest && inline ? { effect: 'definition' as const } : {};
  const fingerprint = inline?.fingerprint ?? proposal.hash;
  const id = 'version-' + fingerprint.slice(0, 24);
  const goal = { ...(inline ? inlineDefinitionStep : definitionStep), status: 'started' } as const;
  const upcoming = inline?.upcoming ?? [];
  if (!run.state.pending) {
    const goals = [goal, ...upcoming.map(step => ({ ...step, status: 'pending' as const }))];
    await run.send('turn', { v: 1, turn: { kind: 'goal', goal, goals } });
    const pending = { id, n: run.nextNumber, ...effect, kind: 'confirm', fields: [], goal: goal.id, fingerprint } as const;
    await run.send('turn', { v: 1, ...effect, turn: { kind: 'connector-version', id, proposal, ...(inline ? { use: inline.use } : {}) } }, s => ({ ...s, pending }));
  } else if (run.state.pending.id !== id || run.state.pending.fingerprint !== fingerprint)
    return fail('APPROVAL_UNAVAILABLE');
  const event = await run.next(deadline);
  if (event.kind === 'timeout') return null;
  if (event.kind !== 'answer' || event.secret || event.answer.turn !== id ||
      event.question.fingerprint !== fingerprint || Date.now() >= deadline)
    return fail('APPROVAL_UNAVAILABLE');
  run.update(s => ({ ...s, pending: null }));
  if ('effect' in effect) return 'effect' in event.answer && event.answer.effect === 'definition'
    ? true : fail('APPROVAL_UNAVAILABLE');
  return 'yes' in event.answer ? event.answer.yes : fail('APPROVAL_UNAVAILABLE');
}

async function propose(context: Context, opts: Options) {
  const { draft, binding, download } = context;
  const { proposal, release: { hash, spec } } = packageProposal(draft, opts);
  const deps = await realConversationDeps({
    apiUrl: context.deployment.api,
    devMode: true,
    setup: async () => fail('APPROVAL_UNAVAILABLE'),
  });
  const identity = await deps.identity();
  if (
    !identity ||
    identity.userId !== binding.owner ||
    identity.orgId !== binding.organization ||
    deps.engine.store
      .list(identity.userId)
      .some((s) => s.folder === deps.folder && s.orgId === identity.orgId)
  )
    return fail('APPROVAL_UNAVAILABLE');
  const about = {
    title: 'Create a connector',
    description: 'Review the generated operations before saving this version. Provider access is separate.',
  };
  const state = await openConversation(deps.engine, {
    ...identity,
    projectId: binding.project,
    purpose: 'setup',
    folder: deps.folder,
    about,
    listing: { ...about, branch: binding.branch },
  });
  // A transport lease lasts at most five minutes. Preserve the same conversation,
  // review turn and deadline across leases while the person signs in or reads.
  const waitOneLease = async () => {
    const run = await ConversationRun.start(deps.engine, state, 300);
    try {
      const deadline = Math.min(Date.now() + 270000, Date.parse(state.endsAt));
      if (!run.helloDone) {
        const opened = await run.next(Math.min(deadline, Date.parse(state.openBy)));
        if (opened.kind === 'timeout' && Date.now() < Date.parse(state.openBy)) return null;
        if (
          (opened.kind === 'ended' && opened.code === 'CONVERSATION_NOT_OPENED') ||
          (opened.kind === 'timeout' && Date.now() >= Date.parse(state.openBy))
        )
          return fail('CONVERSATION_NOT_OPENED');
        if (opened.kind !== 'hello') return fail('APPROVAL_UNAVAILABLE');
      }
      const approved = await reviewVersion(run, deadline, proposal);
      if (approved === null && Date.now() < Date.parse(state.endsAt)) return null;
      if (approved === null) return fail('APPROVAL_UNAVAILABLE');
      if (!approved) return fail('DECLINED');
      await download(spec.version);
      const done = { ...definitionStep, status: 'succeeded' } as const;
      await run.send('turn', { v: 1, turn: { kind: 'goal', goal: done, goals: [done] } });
      const ended = await run.end('succeeded', { definitionSaved: true, version: spec.version, hash });
      return { ok: true, id: draft.id, version: spec.version, hash, ended, executionAuthorized: false };
    } catch (error) {
      const code =
        error instanceof Error && error.message === 'DECLINED' ? 'DECLINED' : 'APPROVAL_UNAVAILABLE';
      await run.end(code === 'DECLINED' ? 'cancelled' : 'failed', undefined, code).catch(() => false);
      throw error;
    } finally {
      await run.release();
    }
  };
  const waitForDecision = async (): Promise<NonNullable<Awaited<ReturnType<typeof waitOneLease>>>> =>
    (await waitOneLease()) ?? waitForDecision();
  try {
    await presentFlow(conversationUrl(deps.keepOrigin, state, deps.engine.localRoot), {
      json: opts.json,
      openBy: state.openBy,
      endsAt: state.endsAt,
    });
  } catch {
    await deps.engine.api.cancel(state.id).catch(() => undefined);
    deps.engine.store.erase(state.userId, state.id);
    return fail('APPROVAL_UNAVAILABLE');
  }
  return waitForDecision();
}

export async function executeVersion(
  id: string, opts: Pick<Options, 'checkout' | 'hash' | 'definitionVersion' | 'json' | 'plan' | 'action' | 'planEvents' | 'planAgentFd' | 'createConnector' | 'alternative'>,
  mode: 'add' | 'edit' | 'configure', map: readonly string[], inspect: (path: string) => Promise<Folder>,
) {
  if (mode === 'configure') return fail('UNSUPPORTED_CONFIGURATION');
  if (opts.action === 'rotate') return fail('UNSUPPORTED_ROTATION');
  if (!opts.plan && (mode !== 'add' || map.length !== 1)) return fail('PLAN_REQUIRED');
  const { readPlan, validatePlan, validateChecklist } = await import('../portable/flowContract');
  const { continuousId } = await import('./continuousFlow');
  const raw = opts.plan ? readPlan(opts.plan) : undefined;
  const checklist = Array.isArray(raw) && !!continuousId();
  if (opts.plan && (!raw || typeof raw !== 'object' || !opts.action || mode !== opts.action ||
      (!checklist && ('action' in raw ? raw.action : 'add') !== opts.action))) return { ok: false, code: 'INVALID_PLAN', path: 'plan' };
  const context = await scoped(id, opts, inspect);
  const { binding, draft } = context;
  const version = Number(opts.definitionVersion);
  const { retrievePortable } = await import('./portableRetrieval');
  const recheck = async (candidate = id) => {
    const current = await scoped(candidate, opts, inspect);
    if (Object.entries(binding).some(([key, v]) => current.binding[key as keyof typeof binding] !== v) ||
        (candidate === id && current.draft.intent_revision !== draft.intent_revision))
      return fail('CHECKOUT_REQUIRED');
    return current.download(version);
  };
  const verify = async (candidate = id) => (await recheck(candidate)).selection();
  const saved = await context.findVersion(version);
  const proposed = opts.createConnector ? readDir(opts.createConnector) : undefined;
  const releaseForPlan = saved ?? proposed;
  if (opts.plan && (!releaseForPlan || (proposed && proposed.hash !== opts.hash)))
    return { ok: false, code: 'PIN_MISMATCH', path: 'hash' };
  const validate = checklist ? validateChecklist : validatePlan;
  const checked = opts.plan && opts.action && releaseForPlan
    ? validate(raw, releaseForPlan, opts.hash, map, opts.action) : undefined;
  if (checked && !checked.ok) return checked;
  const base = { id, binding, verify, verifyCandidate: verify, mode, map, json: opts.json,
    ...(checked ? { contract: checked.plan, planEvents: opts.planEvents, planAgentFd: opts.planAgentFd } : {}) };
  if (saved) {
    // Reuse stays pinned. A newer package is only proposed for a separate
    // connector after the user chooses creation in the existing picker.
    const candidate = proposed ?? saved;
    if (candidate.hash !== saved.hash && (candidate.spec.service !== saved.spec.service ||
        candidate.spec.id !== saved.spec.id || candidate.spec.version <= version ||
        !map.every(pair => candidate.spec.fields.some(f => f.field === pair.split('=')[0]))))
      return fail('INVALID_DEFINITION');
    // Selecting creation is the only action that allocates a draft. The original
    // connector, account and project bindings remain untouched.
    const createNew = async (requestId: string, beforeCreate?: () => Promise<void>) => {
      const fresh = await location(context.deployment.api, true);
      if (Object.entries(binding).some(([k,v]) => fresh.binding[k as keyof typeof binding] !== v))
        return fail('CHECKOUT_REQUIRED');
      const token = await fresh.auth.getValidToken();
      if (!token) return fail('CHECKOUT_REQUIRED');
      const intent = createIntent(draft.service_id ?? 'other', draft.service_id ? undefined : draft.service_name,
        [binding.project]);
      if (!checked || !beforeCreate) return fail('CHECKOUT_REQUIRED');
      await beforeCreate();
      const created = await registry(context.deployment, { org: binding.organization, owner: binding.owner }, token.access_token)
        .create(intent, requestId);
      if (created.id === id) return fail('INVALID_DEFINITION');
      const load = async () => {
        const current = await scoped(created.id, { hash: candidate.hash, checkout: [process.cwd()] }, inspect);
        if (current.draft.intent_revision !== created.intent_revision ||
            Object.entries(binding).some(([k,v]) => current.binding[k as keyof typeof binding] !== v))
          return fail('CHECKOUT_REQUIRED');
        return current;
      };
      if (await (await load()).findVersion(candidate.spec.version)) return fail('INVALID_DEFINITION');
      const reload = async () => (await load()).download(candidate.spec.version);
      const { artifact, specText, hash } = candidate;
      return { ...base, id: created.id, release: candidate, reload, verify: async () => (await reload()).selection(),
        proposal: { id: created.id, revision: created.intent_revision, bindings: created.bindings, artifact, specText, hash } };
    };
    return retrievePortable({ ...base, release: saved, selection: saved.selection(), alternative: opts.alternative, ...(checked && mode === 'add' ? { createNew } : {}) });
  }
  if (!opts.createConnector) return fail('DEFINITION_UNAVAILABLE');
  const { release, proposal } = packageProposal(draft, { hash: opts.hash, directory: opts.createConnector });
  if (release.spec.version !== version) return fail('INVALID_DEFINITION');
  return retrievePortable({ ...base, release, proposal, reload: () => recheck() });
}

export function registerVersions(connector: Command, inspect: (path: string) => Promise<Folder>) {
  const invoke = async (work: () => Promise<unknown>) => {
    try {
      console.log(JSON.stringify(await work()));
    } catch (error) {
      const code =
        error instanceof Error && Object.hasOwn(codes, error.message)
          ? (error.message as keyof typeof codes)
          : 'DEFINITION_UNAVAILABLE';
      console.log(JSON.stringify({ ok: false, code, remedy: codes[code] }));
      process.exit(1);
    }
  };
  connector
    .command('standard')
    .description('Print the v2 definition and bundle schemas')
    .option('--json')
    .action(async () => {
      const { flowContract } = await import('../portable/flowContract');
      console.log(JSON.stringify({ schema, bundleSchema, runner: runnerContract, flowContract }));
    });
  connector
    .command('package <directory>')
    .description('Validate portable source and compute its digest without execution')
    .option('--json')
    .action((dir) =>
      invoke(async () => {
        const release = readDir(dir);
        const { spec, hash } = release;
        return { ok: true, hash, version: spec.version, service: spec.service, offline: true, runner: runnerCoverage(release) };
      }),
    );
  connector
    .command('validate-plan <source>')
    .description('Check a connector flow offline against the exact package and requested outputs')
    .option('--action <action>', 'add or edit', 'add')
    .option('--plan <file>', 'public flow plan JSON')
    .option('--file <file>', 'ordered {id,title} rows for one unambiguous Add/Edit route')
    .requiredOption('--hash <sha256>', 'expected package digest')
    .requiredOption('--map <field=VARIABLE>', 'repeat for each requested output',
      (field: string, prior: readonly string[] = []) => [...prior, field])
    .option('--json')
    .action(async (source: string, opts: Readonly<{ plan?: string; file?: string; hash: string; map: readonly string[]; action: import('../portable/flowContract').PlanAction }>) => {
      const { checkPlanFile } = await import('../portable/flowContract');
      const plan = opts.file ?? opts.plan;
      const result = plan && !(opts.file && opts.plan)
        ? checkPlanFile(source, {...opts,plan,checklist:!!opts.file})
        : { ok:false, offline:true, executionAuthorized:false, code:'INVALID_PLAN', path:'plan' };
      console.log(JSON.stringify(result));
      if (!result.ok) process.exit(1);
    });
  connector
    .command('exercise <source>')
    .description('Check portable operations with synthetic cases, without provider access')
    .requiredOption('--cases <json>')
    .requiredOption('--hash <sha256>')
    .option('--json')
    .action((dir: string, opts: Readonly<{ cases: string; hash: string }>) =>
      invoke(async () => {
        try {
          const definition = exerciseSource(dir, opts.hash);
          const { exercise } = await import('../portable/exercise');
          return { ok: true, runner: runnerCoverage(definition), ...(await exercise(definition, opts.hash, readFixtures(opts.cases))) };
        } catch (error) {
          if (error instanceof Error && error.message === 'LOGIN_CASE_REQUIRED') return fail('LOGIN_CASE_REQUIRED');
          return fail('EXERCISE_FAILED');
        }
      }),
    );
  const base = (verb: string, description: string) =>
    connector
      .command(verb + ' <id>')
      .description(description)
      .requiredOption('--hash <sha256>', 'exact reviewed digest')
      .option(
        '--checkout <directory>',
        'paired checkout, repeat per selected project',
        (value: string, prev: readonly string[] = []) => [...prev, value],
      )
      .option('--json');
  base('propose', 'Review a version in Keep and verify the stored bytes')
    .requiredOption('--directory <directory>')
    .action((id: string, _opts: unknown, cmd: Command) =>
      invoke(async () => {
        const opts = cmd.optsWithGlobals<Options>();
        return propose(await scoped(id, opts, inspect), opts);
      }),
    );
  const execute = (id: string, opts: Options, mode: 'add' | 'edit' | 'configure', map: readonly string[]) =>
    invoke(() => executeVersion(id, opts, mode, map, inspect));
  base(
    'configure',
    'Standalone configuration requires separate authority and is unavailable in this release',
  )
    .requiredOption('--definition-version <number>')
    .action((id: string, _opts: unknown, cmd: Command) =>
      execute(id, cmd.optsWithGlobals<Options>(), 'configure', []),
    );
  base('retrieve', 'Use a planned connector in Keep or add one server secret manually or from an existing value')
    .option('--plan <file>', 'validated public flow plan JSON required for provider access')
    .requiredOption('--definition-version <number>')
    .requiredOption('--mode <mode>', 'add or edit')
    .requiredOption(
      '--map <field=VARIABLE>',
      'repeat per destination variable',
      (value: string, prev: readonly string[] = []) => [...prev, value],
    )
    .action((id: string, _opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals<
        Options & Readonly<{ mode: 'add' | 'edit'; map: readonly string[] }>
      >();
      if (opts.mode !== 'add' && opts.mode !== 'edit') return invoke(async () => fail('INVALID_VARIABLES'));
      return execute(id, { ...opts, action: opts.mode }, opts.mode, opts.map);
    });
  base('fetch', 'Verify an approved version without running it')
    .requiredOption('--definition-version <number>')
    .option('--out <file>')
    .action((id: string, _opts: unknown, cmd: Command) =>
      invoke(async () => {
        const opts = cmd.optsWithGlobals<Options>();
        const { download } = await scoped(id, opts, inspect);
        const { spec, hash, artifact, selection } = await download(Number(opts.definitionVersion));
        const source = selection();
        if (opts.out) {
          if (!opts.out.endsWith('.json')) return fail('FILE_UNAVAILABLE');
          try {
            writeFileSync(opts.out, artifact, { flag: 'wx', mode: 0o600 });
          } catch {
            return fail('FILE_UNAVAILABLE');
          }
        }
        return {
          ok: true,
          id,
          hash,
          version: spec.version,
          service: spec.service,
          configuration: source.configuration,
          configuration_revision: source.revision,
          executionAuthorized: false,
        };
      }),
    );
}
