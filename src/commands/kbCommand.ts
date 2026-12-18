import { startAgentSignInInstead } from '../auth/agentSignIn';
import { ERROR_CODES } from '../types/index';
import { AuthService } from '../auth/authService';
import { resolveKeepOrigin } from '../config/keepOrigin';
import { resolveActiveUrl } from '../config/profileConfig';

const errors = {
  KB_INVALID_REF: 'Use a guide ID from capy kb.',
  KB_MISSING: 'No guide yet. Check the provider documentation and current project evidence.',
  NOT_SIGNED_IN: 'Sign in to Capy and retry the lookup.',
  KB_FORBIDDEN: 'Check your Capy access in Keep before retrying.',
  KB_UNAVAILABLE: 'Reader unavailable. Check the provider documentation or retry later.',
} as const;
const failure = (code: keyof typeof errors) => ({ ok: false, code, error: errors[code] } as const);

// Never forward credentials to a different deployment, including arbitrary dev overrides.
export function pairedOrigins(api: string, keep: string, dev: boolean) {
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/;
  return (api === 'https://api.capy.sc' && keep === 'https://keep.capy.sc')
    || (dev && api === 'https://staging-api.capy.sc' && keep === 'https://staging-keep.capy.sc')
    || (dev && loopback.test(api) && loopback.test(keep));
}

const validId = (id: string) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
const safeText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value);

async function get(origin: string, token: string, path: string) {
  const response = await fetch(origin + '/kb/' + path, {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401) return failure('NOT_SIGNED_IN');
  if (response.status === 403) return failure('KB_FORBIDDEN');
  if (response.status === 404) return failure('KB_MISSING');
  if (!response.ok) return failure('KB_UNAVAILABLE');
  const data = await response.json() as Record<string, unknown>;
  if (typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision)) return failure('KB_UNAVAILABLE');
  return {ok:true, revision:data.revision, data} as const;
}

function summaries(rows: unknown, prefix: string): readonly string[] {
  if (!Array.isArray(rows)) throw new Error('KB_UNAVAILABLE');
  return rows.map(entry => {
    if (!entry || typeof entry.id !== 'string' || !validId(entry.id) || !safeText(entry.label)) throw new Error('KB_UNAVAILABLE');
    return prefix + entry.id + ' — ' + entry.label;
  });
}

export async function lookup(origin: string, token: string, ref: string) {
  const target = ref.startsWith('target/');
  const id = target ? ref.slice(7) : ref;
  if (ref && !validId(id)) return failure('KB_INVALID_REF');
  try {
    if (!ref) {
      const [services,targets] = await Promise.all(['services','targets'].map(path => get(origin,token,path)));
      if (!services.ok) return services;
      if (!targets.ok) return targets;
      if (services.revision !== targets.revision) return failure('KB_UNAVAILABLE');
      const document = [...summaries(services.data.services,''), ...summaries(targets.data.targets,'target/')].join('\n');
      return {ok:true, revision:services.revision, ref, document} as const;
    }
    const result = await get(origin,token,(target ? 'targets/' : 'services/') + id);
    if (!result.ok) return result;
    const {revision,data} = result;
    if (data.kind !== (target ? 'target' : 'service') || data.id !== id || !safeText(data.content)) return failure('KB_UNAVAILABLE');
    return {ok:true,revision,ref,document:data.content} as const;
  } catch { return failure('KB_UNAVAILABLE'); }
}

export async function verifyTemplate(origin: string, token: string, revision: string) {
  const template = await get(origin,token,'services/supabase/connector');
  if (!template.ok || template.revision !== revision || template.data.id !== 'supabase') return false;
  const options = template.data.preferences;
  const matches = (id: string, kind: string) => Array.isArray(options) && options.some(p =>
    p?.id === id && p.kind === kind && p.type === 'boolean' && p.required === false);
  return Array.isArray(options) && options.length === 2
    && matches('testOnly','constraint') && matches('preferCli','preference');
}

async function read(ref: string, dev: boolean, json: boolean) {
  const origin = resolveActiveUrl(dev);
  if (!pairedOrigins(origin, resolveKeepOrigin(), dev)) return failure('KB_UNAVAILABLE');
  const auth = new AuthService(undefined, dev);
  const session = await auth.authenticateSilent();
  if (!session.success && json) startAgentSignInInstead(true, ERROR_CODES.AUTH_FAILED, session.error_code);
  if (!session.success && ['network','server_error'].includes(session.error_code ?? '')) return failure('KB_UNAVAILABLE');
  const token = session.success ? await auth.getValidToken() : null;
  return token ? lookup(origin, token.access_token, ref) : failure('NOT_SIGNED_IN');
}

export async function kbCommand(ref: string, json: boolean, dev: boolean) {
  const result = await read(ref, dev, json).catch(() => failure('KB_UNAVAILABLE'));
  if (json) console.log(JSON.stringify(result));
  else if (result.ok) console.log(result.document + '\nBrain revision ' + result.revision);
  else console.error(result.error);
  return result.ok ? 0 : result.code === 'KB_MISSING' ? 3 : 1;
}
