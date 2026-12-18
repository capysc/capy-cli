import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { canInstallSupabase } from './installSupabase';
import { supabaseAvailable } from './supabaseTool';

export const order = ['api','cli','browser'] as const;
type Route = typeof order[number];
type Operation = Readonly<{
  operation:string;
  scope:'read'|'separate_approval';
  // null means the vendor does not expose the requested value by this route.
  vendor:Readonly<Record<Route,string|null>>;
  integrated:readonly Route[];
  note:string;
}>;
export type RemoteSignIn = 'sealed_verification_code' | 'unverified';
export const signInGuidance = 'For each operation prefer the API, then CLI, then browser. Reuse an approved runner session. For new sign-in prefer remote device grant authorization (DGA) through Keep. Never rely on a localhost callback, tunnel or forwarded port. If remote auth is unreachable, say “auth is unreachable” and offer the provider dashboard through Keep. Use protected input for secrets. Stop on refusal, scope mismatch or uncertain writes. Never switch routes to bypass a denial.';

// Describe new sign-in separately from per-operation capability. An API
// can be the first choice even when we cannot establish a fresh session.
export function signInRoute(remote:RemoteSignIn, session:'approved'|'missing'|'denied') {
  if (session==='denied') return {route:'stop',reason:'authorization denied'} as const;
  if (session==='approved') return {route:'runner_session'} as const;
  return remote==='sealed_verification_code'
    ? {route:'remote_code',via:'keep'} as const
    : {route:'browser',reason:'auth is unreachable',via:'keep'} as const;
}

export type ProviderRoutes = Readonly<{
  remoteSignIn:RemoteSignIn;
  tool:string;
  operations:readonly Operation[];
  cliState:()=> 'pinned'|'installable'|'unavailable'|'on_path_unverified'|'missing';
}>;

// A binary name is evidence of presence only. Never execute a workspace
// binary, look inside credential files, or infer access from PATH.
export function onPath(binary:string,path=process.env.PATH ?? '') {
  return path.split(delimiter).filter(isAbsolute).some(dir=>{
    try {
      const file=join(dir,binary);
      accessSync(file,constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

export function describeRoutes(config:ProviderRoutes) {
  const cli=config.cliState();
  const operations=config.operations.map(({operation,scope,vendor,integrated,note})=>{
    const routes=order.map(route=>({
      route,capability:vendor[route],
      status:vendor[route]===null ? 'unsupported'
        : scope==='separate_approval' ? 'separate_approval'
        : !integrated.includes(route) ? 'not_integrated'
        : route==='cli' && cli!=='pinned' ? cli
        : route==='browser' ? 'operator_confirmation' : 'check_authorization',
    }));
    const first=routes.find(r=>r.capability && integrated.includes(r.route) && (r.route!=='cli' || cli==='pinned'));
    return {operation,scope,routes,firstToCheck:first?.route ?? null,note};
  });
  const authentication={
    preferred:'remote_device_grant',localhostCallback:false,remoteSignIn:config.remoteSignIn,
    withSession:signInRoute(config.remoteSignIn,'approved'),
    withoutSession:signInRoute(config.remoteSignIn,'missing'),
    denied:signInRoute(config.remoteSignIn,'denied'),
  } as const;
  return {order,tool:config.tool,cli,authorization:'unchecked',authentication,operations} as const;
}

export const supabaseRoutes:ProviderRoutes={
  remoteSignIn:'sealed_verification_code',tool:'supabase@3.6.0',
  cliState:()=>supabaseAvailable() ? 'pinned' : canInstallSupabase() ? 'installable' : 'unavailable',
  operations:[
    {operation:'discover-project',scope:'read',vendor:{
      api:'GET /v1/projects',cli:'supabase projects list',browser:'Supabase dashboard project reference',
    },integrated:['api','cli','browser'],note:'Verify the intended account and project, including preview branches.'},
    {operation:'read-publishable',scope:'read',vendor:{
      api:'GET /v1/projects/{ref}/api-keys',cli:'supabase projects api-keys',browser:'Project Settings > API Keys',
    },integrated:['api','cli','browser'],note:'Use only a unique publishable key. Privileged server keys are outside this connector.'},
    {operation:'resolve-url',scope:'read',vendor:{
      api:'GET /v1/projects/{ref}',cli:'supabase projects list',browser:'Project Connect dialog',
    },integrated:['api','cli','browser'],note:'The runner derives the standard project URL from the confirmed project reference.'},
  ],
};

export const resendRoutes:ProviderRoutes={
  remoteSignIn:'unverified',tool:'resend',
  cliState:()=>onPath('resend') ? 'on_path_unverified' : 'missing',
  operations:[
    {operation:'verify-sending-domain',scope:'read',vendor:{
      api:'GET /domains/{id}',cli:'resend domains get',browser:'Resend Domains > Sending',
    },integrated:['api','browser'],note:'Check the team and the domain’s own records. A sending key cannot inspect domains. DNS edits require independent approval.'},
    {operation:'recover-existing-token',scope:'read',vendor:{api:null,cli:null,browser:null},integrated:[],
      note:'Only metadata is available after issuance. Ask for a saved token in the protected Keep input. Stop if unavailable.'},
    {operation:'import-saved-key',scope:'read',vendor:{
      api:null,cli:null,browser:'Keep protected input',
    },integrated:['browser'],note:'Confirm sending-only access and exact domain. Never request the key in chat.'},
    {operation:'confirm-sender',scope:'read',vendor:{
      api:null,cli:null,browser:'Keep protected input',
    },integrated:['browser'],note:'Confirm the application sender. Domain verification alone cannot determine the mailbox name.'},
    {operation:'issue-sending-key',scope:'separate_approval',vendor:{
      api:'POST /api-keys',cli:'resend api-keys create',browser:'Resend API keys > Create API key',
    },integrated:['api'],note:'Separate from retrieval. Require sending_access and the verified domain ID. Without an approved management session use the dashboard through Keep. No remote DGA verified for Resend CLI 2.34.0.'},
  ],
};
