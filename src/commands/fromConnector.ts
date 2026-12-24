import { inspectFolder } from './connectorRegistryCommand';
import { executeVersion } from './connectorVersionCommand';
import { mappings } from '../portable/mappings';

type Options = Readonly<{
  from?: string;
  plan?: string;
  planEvents?: boolean;
  planAgentFd?: string;
  all?: boolean;
  yes?: boolean;
  skipPrompts?: boolean;
  provider?: string;
  alternative?: readonly string[];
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

export function checkedRequest(mode: 'add' | 'edit' | 'rotate', names: readonly string[], opts: Options) {
  const { from, hash, definitionVersion, map } = opts;
  if ((opts.plan !== undefined && !opts.plan.trim()) ||
      ((opts.planEvents || opts.planAgentFd !== undefined || mode === 'rotate') && !opts.plan) ||
      (mode === 'rotate' && (opts.all || opts.yes || opts.skipPrompts || opts.provider !== undefined ||
        opts.createConnector || opts.alternative || opts.emailDomain)) ||
      (opts.plan && mode === 'edit' && (opts.createConnector || opts.alternative)) ||
      (opts.createConnector !== undefined && !opts.createConnector.trim()) || !from || !hash || !definitionVersion || !map || !/^[1-9][0-9]*$/.test(definitionVersion) ||
      !Number.isSafeInteger(Number(definitionVersion)) || !/^[a-f0-9]{64}$/.test(hash) ||
      (opts.alternative && (opts.alternative.length > 9 || new Set(opts.alternative).size !== opts.alternative.length ||
        opts.alternative.some(id => id === from || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)))) ||
      names.length !== map.length || opts.force || opts.push === false || opts.dryRun ||
      opts.conflict || opts.resolve?.length || opts.pr !== undefined || opts.prBase ||
      mappings(mode === 'rotate' ? 'edit' : mode, map).some((field, index) => field.variable !== names[index]))
    throw Error('INVALID_VARIABLES');
  return { id: from, ...(opts.plan ? { plan: opts.plan, planEvents: opts.planEvents, planAgentFd: opts.planAgentFd, action: mode } : {}), ...(opts.alternative ? { alternative: opts.alternative } : {}), createConnector: opts.createConnector, hash, definitionVersion, map, ...(opts.emailDomain ? { emailDomain: opts.emailDomain } : {}), checkout: opts.checkout, json: opts.json };
}

export async function fromConnector(mode: 'add' | 'edit' | 'rotate', names: readonly string[], opts: Options) {
  const result = await (async () => {
    const request = checkedRequest(mode, names, opts);
    return executeVersion(request.id, request, mode === 'rotate' ? 'edit' : mode, request.map, inspectFolder);
  })().catch((error: unknown) => {
    const code = error instanceof Error && [
      'INVALID_VARIABLES', 'CHECKOUT_REQUIRED', 'SCOPE_CHANGED', 'NOT_SIGNED_IN',
      'RUNNER_UNAVAILABLE', 'DEPLOYMENT_REQUIRED', 'DEFINITION_UNAVAILABLE', 'APPROVAL_UNAVAILABLE',
      'INVALID_DEFINITION', 'CONVERSATION_NOT_OPENED', 'INVALID_AGENT_CHANNEL', 'INVALID_FLOW_PROGRESS',
    ].includes(error.message) ? error.message : 'CONNECTOR_UNAVAILABLE';
    return { ok: false, code };
  });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exit(1);
}
