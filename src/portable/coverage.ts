import { installed, type Profiles } from './transportPolicy';
import { oauthScope, oauthRoute, oauthProfile } from './oauthCapability';
import { pairingScope, terminalRoute, terminalProfile } from './terminalCapability';
import { guidedRoute, trustedGuidedPage } from './guidedEntry';
import type { Portable } from './exercise';

// This describes the installed executor. It never probes sessions, signs in,
// executes source or authorizes provider work.
export const runnerContract = {
  version: 1,
  limits: 'All automated operations must use one access ID, one resource kind and synchronous script handlers. No network, imports, files or process in handlers.',
  transports: 'Choose a reviewed connector transport with the exact tool, version, host, resource and scopes. Use one discover marker from cli.pairing or api.pkce on a single route with script handlers. The installed connector policy must match the authenticated release digest. Require an authenticated flow, approved package, current permissions and independent Keep checks. Unmarked releases require explicit legacy support.',
  phases: {
    discover: 'On response return an array of unique {id,account_id,label?,account_label?}. Use only the provider’s resource name for label. Include account_label only when authenticated discovery provides a readable account or organization name. Never include opaque IDs or secrets in either label. Use authenticated identity to establish ownership. Manual text cannot establish ownership.',
    inspect: 'On response return {ready:boolean,records:[]}. When blocked, include only outstanding non-secret records as flat string or integer properties. Ready implies empty records.',
    read: 'Return exactly the declared fields as nonempty strings. Apply the approved input rules to mapped values. Never return a management credential.',
    mint: 'Optional. Declare one secret field absent from read. Prefer a matching sealed credential. A planned Add may create a missing credential only if included in the authenticated request. Planned Edit cannot issue a credential. Rotation requires separate authority and cannot use this flow. Seal the result before saving it in Keep.',
  },
  api: {
    pkce: {
      scope: oauthScope,
      description: 'Use one api/tool_login route with the reviewed tool, version, endpoint host and resource. Discovery needs the reviewed scopes and runner:oauth-pkce. An optional oauth:PERMISSION must exactly match the granted permission. Only declare inspection when the approved profile requires it. Match the approved scopes. Use the exact input scopes required by the approved profile.',
      requests: 'Use the reviewed GET templates for discovery, inspection and read. Discovery must return authenticated resource IDs. Labels are optional presentation text. Inspection and read must verify the selected resource.',
      issuance: 'Optional mint of one additional server secret using only the reviewed scope, POST endpoint and resource-bound body. Requires an authenticated planned Add covering issuance and the exact mapping. No rotation.',
    },
    login: 'An API using tool_login with PKCE declares its authorization endpoint in discover/login.challenge and register, token, revoke, JWKS, scope and signed account claim paths in args. The runner must independently pin this exact login and each GET.',
    auth: 'tool_login', required: ['discover', 'inspect', 'read'], optional: ['mint'],
    request: 'Receive {phase,account_id,resource?}. Return {method:"GET",url}, or for mint {method:"POST",url,body} with string values. The trusted host checks the exact request.',
    response: 'Receive {phase,account_id,resource?,response,...inputs}. account_id comes from the authenticated provider session. resource is the selected {id,label,account_id}.',
    saved: 'For an existing sealed application credential declare a server secret field in read.fields and runner:saved:FIELD in read.scopes. Omit that field from script output. The trusted host must explicitly grant and supply it for the selected account and resource. No creation or management session fallback.',
    variables: 'Server destinations only. No public framework prefixes. Use a reviewed authenticated route. Ambient API execution is unavailable.',
  },
  cli: {
    auth: 'tool_login', required: ['discover', 'read'], fields: 'public only',
    pairing: {
      scope: pairingScope,
      description: 'Use one cli/tool_login route with the reviewed tool, version, challenge host and resource. Match the exact argument templates. Add runner:terminal-pairing to the reviewed discovery scopes. Use only the reviewed read scopes. Expose only projected public fields for the selected resource.',
    },
    login: 'Discover requires a positive login exercise with input {phase:"login"}. Return {tool,args,challenge:"https://example.test/authorize",reply:"sealed_verification_code"}. Replace the example with the exact HTTPS URL string on an allowed host. No query, fragment or localhost callback. Match the reviewed transport and executable digest.',
    request: 'Return {tool,args} with string arguments. Discovery receives response. Read receives resource:{id} and response. Never use an implicit linked project.',
  },
  browser: 'A single client_sealed browser read requires a trusted page pinned to the exact package hash. Without one, only manual entry and Use Existing are available for a single server-secret Add. No provider API or account configuration is used.',
} as const;

export function runnerCoverage(release: Portable, profiles: Profiles = installed) {
  const { spec, implementations } = release;
  const routes = spec.access.map(route => {
    const { method, id } = route;
    const ops = spec.operations.filter(op => op.access.includes(id));
    const entry = guidedRoute(release,id);
    if (terminalRoute(spec, id, profiles) === 'unsupported' || oauthRoute(spec, id, profiles) === 'unsupported')
      return { id, method, problems: ['UNSUPPORTED_TRANSPORT'], fields: [] };
    if (entry) return { id, method, problems: [], fields: [entry.field],
      ...(!trustedGuidedPage(release) ? { connectorUnavailable: 'GUIDED_POLICY_UNAVAILABLE' as const } : {}) };
    const byVerb = (verb: string) => ops.filter(op => op.verb === verb);
    const read = byVerb('read').flatMap(op => op.fields);
    const minted = byVerb('mint').flatMap(op => op.fields);
    const oauth = method === 'api' && route.auth === 'tool_login' ? oauthProfile(spec, id, profiles) : undefined;
    const required = method === 'api'
      ? runnerContract.api.required.filter(verb => verb !== 'inspect' || oauth?.inspect !== null)
      : runnerContract.cli.required;
    const problems = method === 'browser' ? ['GUIDANCE_ONLY'] : [
      ...(oauth || (method === 'cli' && terminalProfile(spec, id, profiles)) ? [] : ['AUTH_UNSUPPORTED']),
      ...required.filter(verb => byVerb(verb).length !== 1).map(verb => 'REQUIRE_ONE_' + verb.toUpperCase()),
      ...(ops.some(op => !implementations.some(i => i.operation === op.id && i.access === id &&
        i.handler.kind === 'script')) ? ['SCRIPT_REQUIRED'] : []),
      ...(new Set(ops.map(op => op.resource)).size !== 1 ? ['RESOURCE_MISMATCH'] : []),
      ...(method === 'cli' && spec.fields.some(f => f.exposure !== 'public') ? ['CLI_REQUIRES_PUBLIC_FIELDS'] : []),
      ...(method === 'api' && byVerb('mint').length &&
        (byVerb('mint').length !== 1 || minted.length !== 1 || read.includes(minted[0]) ||
          !spec.fields.some(f => f.field === minted[0] && f.type === 'secret' && f.exposure === 'server'))
        ? ['REQUIRE_ONE_SCOPED_SECRET'] : []),
    ];
    const fields = problems.length ? [] : [...read, ...(method === 'api' ? minted : [])];
    return { id, method, problems, fields };
  });
  const completeRoutes = routes.filter(route => !route.problems.length && !('connectorUnavailable' in route && route.connectorUnavailable) &&
    spec.fields.every(f => route.fields.includes(f.field))).map(route => route.id);
  return { completeRoutes, routes, executionAuthorized: false, check: 'static' } as const;
}
