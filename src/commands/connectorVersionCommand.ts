import { runnerContract, runnerCoverage } from '../portable/coverage';
import { selectionOf } from '../portable/configuration';
import { writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { resolveActiveUrl } from '../config/profileConfig';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { ConversationRun, conversationUrl, openConversation } from '../conversation/engine';
import { presentFlow } from '../connectors/presentFlow';
import { registry, verifyFolders, validId } from '../connectors/draftRegistry';
import { parsePortable } from '../portable/definition';
import { packDirectory, readFixtures, exerciseSource } from '../portable/package';
import schema from '../portable/connector.schema.json';
import bundleSchema from '../portable/bundle.schema.json';
import { location } from './connectorLocation';
import { realConversationDeps } from './setupConversation';

const origin = 'https://staging-api.capy.sc';
const codes = {
  RUNNER_UNAVAILABLE: 'Check the local tool grant, approved mappings and executable digest.',
  INVALID_VARIABLES: 'Check the selected fields, variable names and mode.',
  CONVERSATION_NOT_OPENED: 'Restart the request and open the new Keep link before its deadline.',
  LOGIN_CASE_REQUIRED: 'Exercise discover with phase login and the exact HTTPS challenge URL string.',
  EXERCISE_FAILED: 'Check synthetic cases, coverage, digest and handler outputs.',
  INVALID_DEFINITION: 'Check the v2 directory, implementation coverage and spec digest.',
  STAGING_REQUIRED: 'Use the staging CLI and staging Keep.',
  CHECKOUT_REQUIRED: 'Check the draft and every selected project and branch.',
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
  directory: string;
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
  if (resolveActiveUrl(true) !== origin || resolveKeepOrigin() !== 'https://staging-keep.capy.sc')
    return fail('STAGING_REQUIRED');
  if (!validId(id) || !validHash(opts.hash)) return fail('INVALID_DEFINITION');
  const { auth, binding } = await location(origin, true, true);
  const scope = { org: binding.organization, owner: binding.owner };
  const token = await auth.getValidToken();
  if (!token) return fail('CHECKOUT_REQUIRED');
  const draft = await registry(scope, token.access_token).get(id);
  const folders = await Promise.all((opts.checkout ?? [process.cwd()]).map(inspect));
  if (
    verifyFolders(scope, folders, draft.bindings).length ||
    !folders.some((f) => f.project_id === binding.project && f.branch === binding.branch)
  )
    return fail('CHECKOUT_REQUIRED');
  const download = async (version: number) => {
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
    }>;
    const checked = parsePortable(data.artifact, data.specText);
    if (
      data.org_id !== scope.org ||
      data.id !== id ||
      data.version !== version ||
      checked.spec.version !== version ||
      data.hash !== opts.hash ||
      checked.hash !== opts.hash ||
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
  return { draft, binding, download };
}

async function propose(context: Awaited<ReturnType<typeof scoped>>, opts: Options) {
  const { draft, binding, download } = context;
  const { artifact, specText, hash, spec } = readDir(opts.directory);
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
  const deps = await realConversationDeps({
    apiUrl: origin,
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
  const id = 'version-' + hash.slice(0, 24);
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
      const goal = { id: 'definition', name: 'Review connector', status: 'started' } as const;
      if (!run.state.pending) {
        await run.send('turn', { v: 1, turn: { kind: 'goal', goal, goals: [goal] } });

        const pending = {
          id,
          n: run.nextNumber,
          kind: 'confirm',
          fields: [],
          goal: goal.id,
          fingerprint: hash,
        } as const;
        await run.send('turn', { v: 1, turn: { kind: 'connector-version', id, proposal } }, (s) => ({
          ...s,
          pending,
        }));
      } else if (run.state.pending.id !== id || run.state.pending.fingerprint !== hash)
        return fail('APPROVAL_UNAVAILABLE');
      const event = await run.next(deadline);
      if (event.kind === 'timeout' && Date.now() < Date.parse(state.endsAt)) return null;
      if (
        event.kind !== 'answer' ||
        event.answer.turn !== id ||
        event.question.fingerprint !== hash ||
        !('yes' in event.answer)
      )
        return fail('APPROVAL_UNAVAILABLE');
      run.update((s) => ({ ...s, pending: null }));
      if (!event.answer.yes) return fail('DECLINED');
      await download(spec.version);
      const done = { ...goal, status: 'succeeded' } as const;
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
    await presentFlow(conversationUrl(deps.keepOrigin, state), {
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
  id: string, opts: Pick<Options, 'checkout' | 'hash' | 'definitionVersion' | 'json'>,
  mode: 'add' | 'edit' | 'configure', map: readonly string[], inspect: (path: string) => Promise<Folder>,
) {
  const { binding, download } = await scoped(id, opts, inspect);
  const release = await download(Number(opts.definitionVersion));
  const { retrievePortable } = await import('./portableRetrieval');
  const verify = async (candidate = id) => {
    const current = await scoped(candidate, opts, inspect);
    if (Object.entries(binding).some(([k, v]) => current.binding[k as keyof typeof binding] !== v))
      fail('CHECKOUT_REQUIRED');
    return (await current.download(release.spec.version)).selection();
  };
  return retrievePortable({
    id,
    binding,
    release,
    selection: release.selection(),
    verify,
    verifyCandidate: verify,
    mode,
    map,
    json: opts.json,
  });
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
    .action(() => {
      console.log(JSON.stringify({ schema, bundleSchema, runner: runnerContract }));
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
    'Confirm a provider account and source in Keep without reading or writing application variables',
  )
    .requiredOption('--definition-version <number>')
    .action((id: string, _opts: unknown, cmd: Command) =>
      execute(id, cmd.optsWithGlobals<Options>(), 'configure', []),
    );
  base('retrieve', 'Use a saved connector with a locally authorized runner and review the write in Keep')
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
      return execute(id, opts, opts.mode, opts.map);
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
