import { inspectFolder } from './connectorRegistryCommand';
import { executeVersion } from './connectorVersionCommand';
import { mappings } from './portableRetrieval';

type Options = Readonly<{
  from?: string;
  createConnector?: string;
  hash?: string;
  definitionVersion?: string;
  map?: readonly string[];
  emailDomain?: readonly string[];
  checkout?: readonly string[];
  force?: boolean;
  push?: boolean;
  dryRun?: boolean;
  conflict?: string;
  resolve?: readonly string[];
  pr?: boolean;
  prBase?: string;
  json?: boolean;
}>;

export function checkedRequest(mode: 'add' | 'edit', names: readonly string[], opts: Options) {
  const { from, hash, definitionVersion, map } = opts;
  if ((opts.createConnector !== undefined && !opts.createConnector.trim()) || !from || !hash || !definitionVersion || !map || !/^[1-9][0-9]*$/.test(definitionVersion) ||
      !Number.isSafeInteger(Number(definitionVersion)) || !/^[a-f0-9]{64}$/.test(hash) ||
      names.length !== map.length || opts.force || opts.push === false || opts.dryRun ||
      opts.conflict || opts.resolve?.length || opts.pr !== undefined || opts.prBase ||
      mappings(mode, map).some((field, index) => field.variable !== names[index]))
    throw Error('INVALID_VARIABLES');
  return { id: from, createConnector: opts.createConnector, hash, definitionVersion, map, ...(opts.emailDomain ? { emailDomain: opts.emailDomain } : {}), checkout: opts.checkout, json: opts.json };
}

export async function fromConnector(mode: 'add' | 'edit', names: readonly string[], opts: Options) {
  const result = await (async () => {
    const request = checkedRequest(mode, names, opts);
    return executeVersion(request.id, request, mode, request.map, inspectFolder);
  })().catch((error: unknown) => {
    const code = error instanceof Error && [
      'INVALID_VARIABLES', 'CHECKOUT_REQUIRED', 'SCOPE_CHANGED', 'NOT_SIGNED_IN',
      'RUNNER_UNAVAILABLE', 'STAGING_REQUIRED', 'DEFINITION_UNAVAILABLE', 'APPROVAL_UNAVAILABLE',
      'INVALID_DEFINITION', 'CONVERSATION_NOT_OPENED',
    ].includes(error.message) ? error.message : 'CONNECTOR_UNAVAILABLE';
    return { ok: false, code };
  });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exit(1);
}
