import { installed, type Profiles } from './transportPolicy';
import { oauthScope, oauthRoute, oauthProfile } from './oauthCapability';
import { pairingScope, terminalRoute, terminalProfile } from './terminalCapability';
import { guidedRoute } from './guidedEntry';
import type { Portable } from './exercise';

// This describes the installed executor. It never probes sessions, signs in,
// executes source or authorizes a grant.
export const runnerContract = {
  version: 1,
  limits: 'All automated operations must use one access ID, one resource kind and synchronous script handlers. No network, imports, files or process in handlers.',
  transports: 'Choose a reviewed connector transport with the exact tool, version, host, resource and scopes. Use one discover marker from cli.pairing or api.pkce on a single route with script handlers. The installed connector policy must match the authenticated release digest. An exact local grant, package approval and independent Keep checks are required. Unmarked releases require explicit legacy support.',
  phases: {
    discover: 'On response return an array of unique {id,label,account_id,account_label?}. Use only the provider’s resource name for label. Include account_label only when authenticated discovery provides a readable account or organization name. Never include opaque IDs or secrets in either label. Use authenticated identity to establish ownership. Manual text cannot establish ownership.',
    inspect: 'On response return {ready:boolean,records:[]}. When blocked, include only outstanding non-secret records as flat string or integer properties. Ready implies empty records.',
    read: 'Return exactly the declared fields as nonempty strings. Read email inputs by field ID on the response phase and validate against the verified resource. Never return a management credential.',
    mint: 'Optional. Declare one secret field absent from read. Prefer a matching sealed credential. Add may request separate approval to create a missing credential. Planned Edit cannot issue a credential. Rotation is a separate action requiring a supported replacement policy, an explicit local grant for one existing credential and separate approval. Seal the result before saving it in Keep.',
  },
  api: {
    pkce: {
      scope: oauthScope,
      description: 'Use one api/tool_login route with the reviewed tool, version, endpoint host and resource. Discovery needs the reviewed scopes and runner:oauth-pkce. An optional oauth:PERMISSION must exactly match the granted permission. Match the inspect and read scopes. A domain profile may require runner:email-domain:FIELD for each server email in read. Other read outputs must be server text.',
      requests: 'Use the reviewed GET templates for discovery, inspection and read. Discovery must return authenticated resource IDs and labels. Inspection and read must verify the selected resource.',
      issuance: 'Optional mint of one additional server secret using only the reviewed scope, POST endpoint and resource-bound body. Requires planned Add, explicit creation consent and protected mapping approval. No rotation.',
    },
    login: 'An API using tool_login with PKCE declares its authorization endpoint in discover/login.challenge and register, token, revoke, JWKS, scope and signed account claim paths in args. The runner must independently pin this exact login and each GET.',
    auth: 'ambient', required: ['discover', 'inspect', 'read'], optional: ['mint'],
    request: 'Receive {phase,account_id,resource?}. Return {method:"GET",url}, or for mint {method:"POST",url,body} with string values. The trusted host checks the exact request.',
    response: 'Receive {phase,account_id,resource?,response,...inputs}. account_id comes from the customer runner session. resource is the selected {id,label,account_id}.',
    saved: 'For an existing sealed application credential declare a server secret field in read.fields and runner:saved:FIELD in read.scopes. Omit that field from script output. The trusted host must explicitly grant and supply it for the selected account and resource. No creation or management session fallback.',
    variables: 'Server destinations only. No public framework prefixes. Use a customer-controlled authenticated host. No client_sealed executor in this build.',
  },
  cli: {
    auth: 'tool_login', required: ['discover', 'read'], fields: 'public only',
    pairing: {
      scope: pairingScope,
      description: 'Use one cli/tool_login route with the reviewed tool, version, challenge host and resource. Match the exact argument templates. Add runner:terminal-pairing to the reviewed discovery scopes. Use only the reviewed read scopes. Expose only projected public fields for the selected resource.',
    },
    login: 'Discover requires a positive login exercise with input {phase:"login"}. Return {tool,args,challenge:"https://example.test/authorize",reply:"sealed_verification_code"}. Replace the example with the exact HTTPS URL string on an allowed host. No query, fragment or localhost callback. Match the pinned grant.',
    request: 'Return {tool,args} with string arguments. Discovery receives response. Read receives resource:{id} and response. Never use an implicit linked project.',
  },
  browser: 'A single client_sealed browser read guides protected variable entry after connector approval. No provider API or account configuration is used.',
} as const;

export function runnerCoverage(release: Portable, profiles: Profiles = installed) {
  const { spec, implementations } = release;
  const routes = spec.access.map(route => {
    const { method, id } = route;
    const ops = spec.operations.filter(op => op.access.includes(id));
    const entry = guidedRoute(release,id);
    if (terminalRoute(spec, id, profiles) === 'unsupported' || oauthRoute(spec, id, profiles) === 'unsupported')
      return { id, method, problems: ['UNSUPPORTED_TRANSPORT'], fields: [] };
    if (entry) return {id,method,problems:[],fields:[entry.field]};
    const byVerb = (verb: string) => ops.filter(op => op.verb === verb);
    const read = byVerb('read').flatMap(op => op.fields);
    const minted = byVerb('mint').flatMap(op => op.fields);
    const required = method === 'api' ? runnerContract.api.required : runnerContract.cli.required;
    const oauth = method === 'api' && route.auth === 'tool_login' && oauthProfile(spec, id, profiles) &&
      read.every(field => spec.fields.some(f => f.field === field && f.exposure === 'server' && (f.type === 'email' || f.type === 'text')));
    const problems = method === 'browser' ? ['GUIDANCE_ONLY'] : [
      ...(oauth || (method === 'cli' ? terminalProfile(spec, id, profiles) : route.auth === runnerContract.api.auth) ? [] : ['AUTH_UNSUPPORTED']),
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
  const completeRoutes = routes.filter(route => !route.problems.length &&
    spec.fields.every(f => route.fields.includes(f.field))).map(route => route.id);
  return { completeRoutes, routes, executionAuthorized: false, check: 'static' } as const;
}
