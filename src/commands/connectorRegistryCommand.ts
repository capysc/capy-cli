import { registerVersions } from './connectorVersionCommand';
import type { Command } from 'commander';
import { writeFileSync } from 'node:fs';
import { ProjectManager } from '../core/projectManager';
import { resolveActiveUrl } from '../config/profileConfig';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { createIntent, draftErrors, registry, reject, verifyFolders } from '../connectors/draftRegistry';
import { location } from './connectorLocation';

type Args = Readonly<{
  checkout?: readonly string[];
  binding?: readonly string[];
  requestId?: string;
  name?: string;
  out?: string;
  dryRun?: boolean;
  json?: boolean;
}>;
export async function inspectFolder(dir: string) {
  const pm = new ProjectManager(dir);
  const state = await pm.detectProjectState();
  const keep = pm.readKeepFile();
  const branch = pm.readActiveBranch();
  if (
    !state.projectId ||
    !state.organizationId ||
    !state.userId ||
    !branch ||
    state.activeBranch !== branch ||
    keep?.org_id !== state.organizationId ||
    keep.project_id !== state.projectId
  )
    return reject('CHECKOUT_REQUIRED');
  return { org: state.organizationId, owner: state.userId, project_id: state.projectId, branch };
}

async function perform(verb: 'list' | 'create' | 'setup', arg: string, opts: Args, guide: readonly string[]) {
  if (
    resolveActiveUrl(true) !== 'https://staging-api.capy.sc' ||
    resolveKeepOrigin() !== 'https://staging-keep.capy.sc'
  )
    return reject('STAGING_REQUIRED');
  const intent = verb === 'create' ? createIntent(arg, opts.name, opts.binding ?? []) : undefined;
  if (intent && (!opts.requestId || opts.dryRun)) return reject('DRAFT_INVALID');
  const origin = resolveActiveUrl(true);
  const { auth, binding } = await location(origin, true, true);
  const token = await auth.getValidToken();
  if (!token) return reject('NOT_SIGNED_IN');
  const scope = { org: binding.organization, owner: binding.owner };
  const client = registry(scope, token.access_token);
  if (verb === 'list') {
    const drafts = await client.list();
    const response = await fetch(
      origin + '/orgs/' + encodeURIComponent(scope.org) + '/connector-definitions',
      {
        headers: { Authorization: 'Bearer ' + token.access_token },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!response.ok) return reject('DRAFT_UNAVAILABLE');
    const data = (await response.json()) as Readonly<{
      org_id: string;
      specs: readonly Readonly<{
        id: string;
        version: number;
        hash: string;
        status: string;
        provider: string;
        configuration?: unknown;
      }>[];
    }>;
    if (data.org_id !== scope.org || !Array.isArray(data.specs)) return reject('DRAFT_UNVERIFIED');
    const definitions = data.specs.map(({ id, version, hash, status, provider, configuration }) => {
      const draft = drafts.find((d) => d.id === id);
      if (
        !draft ||
        (draft.service_id && draft.service_id !== provider) ||
        status !== 'approved' ||
        typeof hash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(hash) ||
        !Number.isSafeInteger(version) ||
        version < 1
      )
        return reject('DRAFT_UNVERIFIED');
      if (configuration == null) return { id, version, hash, provider, status, configured: false };
      if (
        typeof configuration !== 'object' ||
        !('connector_id' in configuration) ||
        configuration.connector_id !== id ||
        !('organization_id' in configuration) ||
        configuration.organization_id !== scope.org ||
        !('revision' in configuration) ||
        typeof configuration.revision !== 'number' ||
        !Number.isSafeInteger(configuration.revision) ||
        configuration.revision < 1 ||
        !('definition' in configuration) ||
        !configuration.definition ||
        typeof configuration.definition !== 'object' ||
        !('version' in configuration.definition) ||
        configuration.definition.version !== version ||
        !('hash' in configuration.definition) ||
        configuration.definition.hash !== hash
      )
        return reject('DRAFT_UNVERIFIED');
      return {
        id,
        version,
        hash,
        provider,
        status,
        configured: true,
        configuration_revision: configuration.revision,
      };
    });
    return { ok: true, drafts, definitions };
  }
  const folders = await Promise.all((opts.checkout ?? [process.cwd()]).map(inspectFolder));
  if (!folders.some((f) => f.project_id === binding.project && f.branch === binding.branch))
    return reject('DRAFT_MISMATCH');
  if (intent) {
    if (verifyFolders(scope, folders, intent.bindings).length) return reject('CHECKOUT_REQUIRED');
    return { ok: true, draft: await client.create(intent, opts.requestId!) };
  }
  const draft = await client.get(arg);
  const missing = verifyFolders(scope, folders, draft.bindings);
  if (missing.length)
    return { ok: false, code: 'CHECKOUT_REQUIRED', missing, remedy: draftErrors.CHECKOUT_REQUIRED };
  if (opts.out) {
    if (opts.dryRun || !opts.out.endsWith('.json')) return reject('FILE_UNAVAILABLE');
    try {
      writeFileSync(opts.out, JSON.stringify(draft, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (e) {
      return reject((e as NodeJS.ErrnoException).code === 'EEXIST' ? 'FILE_EXISTS' : 'FILE_UNAVAILABLE');
    }
  }
  return { ok: true, draft, guide, executionAuthorized: false };
}

export function registerRegistry(connector: Command, guide: readonly string[]) {
  registerVersions(connector, inspectFolder);
  const append = (input: string, previous: readonly string[] = []) => [...previous, input];
  const invoke = async (verb: 'list' | 'create' | 'setup', arg: string, cmd: Command) => {
    const opts = cmd.optsWithGlobals<Args>();
    const response = await perform(verb, arg, opts, guide).catch((error: unknown) => {
      const key = error instanceof Error ? error.message : '';
      const code = Object.hasOwn(draftErrors, key)
        ? (key as keyof typeof draftErrors)
        : key === 'PROJECT_REQUIRED'
          ? 'CHECKOUT_REQUIRED'
          : 'DRAFT_UNAVAILABLE';
      return { ok: false, code, remedy: draftErrors[code] };
    });
    console.log(JSON.stringify(response, null, opts.json ? undefined : 2));
    if (!response.ok) process.exit(1);
  };
  connector
    .command('list')
    .description('List connector drafts and approved versions without credentials')
    .option('--json')
    .action((_opts, cmd) => invoke('list', '', cmd));
  connector
    .command('create <service>')
    .description('Register one draft without granting access. Check list before creating.')
    .option('--name <name>', 'freeform service name for other')
    .requiredOption(
      '--binding <project-id@branch>',
      'project.id from capy info --json and explicit Capy branch, repeat per folder',
      append,
    )
    .option('--checkout <directory>', 'paired codebase, repeat for every selected project', append)
    .requiredOption('--request-id <uuid>', 'one UUID per intent, reuse it for retries')
    .option('--json')
    .action((service, _opts, cmd) => invoke('create', service, cmd));
  connector
    .command('setup <id>')
    .description('Resume an existing draft and verify its paired checkouts')
    .option('--checkout <directory>', 'paired codebase, repeat for every selected project', append)
    .option('--out <file>', 'write new private draft JSON after verifying all checkouts')
    .option('--json')
    .action((id, _opts, cmd) => invoke('setup', id, cmd));
}
