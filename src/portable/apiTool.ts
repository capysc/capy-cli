import { CredentialStorageFailure } from './discoveryFailure';
import type { InputRule } from './inputRules';
import { savedFields } from './savedFields';
import { isDeepStrictEqual } from 'node:util';
import { operationRunner, type Portable } from './exercise';
import type { Source } from './configuration';
import type { localTool } from './localTool';

type Local = Awaited<ReturnType<typeof localTool>>;
type Row = Readonly<Record<string, unknown>>;
type Mapping = Readonly<{ field: string; variable: string }>;
type Value = Mapping & Readonly<{ value: string }>;
type Request = Readonly<{ method: 'GET' | 'POST'; url: string; body?: Readonly<Record<string, string>> }>;
type Approval = Readonly<{ request: Request; scopes: readonly string[] }>;
type Inspection = Readonly<{ ready: boolean; records: readonly Row[] }>;

// The local host owns authentication, exact allowed requests and sealed handles.
// A proposed operation cannot change independently verified transport policy.
export type ApiHost = Readonly<{
  access: string;
  account: string;
  hash: string;
  check: () => void;
  login: Local['login'];
  expected: (operation: string, resource?: Source, proposal?: unknown) => Request;
  request: (approved: Request, stage: 'discover' | 'inspect' | 'read' | 'issue') => Promise<unknown>;
  inputRules?: readonly InputRule[];
  inspection?: 'absent';
  verifyResponse?: (verb: 'discover' | 'inspect' | 'read', response: unknown, output: unknown,
    resource?: Source) => readonly Source[] | undefined;
  replaceHash?: string;
  issue?: (resource: Source, field: string, approved: Request) => Promise<string>;
  savedFields?: readonly string[];
  saved: (resource: Source, field: string) => Promise<string | null>;
  seal: (resource: Source, field: string, value: string) => Promise<void>;
  parameters: Row;
}>;
const refuse = (): never => { throw Error('SCOPE_CHANGED'); };

export async function apiTool(release: Portable, host: ApiHost, fields: readonly Mapping[]) {
  const invoke = await operationRunner(release);
  const { access, account } = host;
  const route = release.spec.access.find(a => a.id === access);
  if (!account || route?.method !== 'api' || route.auth === 'none' || host.hash !== release.hash) return refuse();
  const operation = (verb: string) => {
    const found = release.spec.operations.filter(o => o.verb === verb && o.access.includes(access));
    return found.length === 1 ? found[0] : refuse();
  };
  const describe = (verb: 'discover' | 'inspect' | 'read' | 'mint', resource?: Source) => {
    host.check();
    if (resource && resource.account_id !== account) return refuse();
    const request = invoke(verb, access, { phase: 'request', resource, account_id: account });
    const allowed = host.expected(operation(verb).id, resource, request);
    return isDeepStrictEqual(request, allowed) ? allowed : refuse();
  };
  const query = async (verb: 'discover' | 'inspect' | 'read', resource?: Source, inputs: Row = {}) => {
    const request = describe(verb, resource);
    if (request.method !== 'GET') return refuse();
    const response = await host.request(request, verb);
    host.check();
    const output = invoke(verb, access, { ...host.parameters, ...inputs, phase: 'response', account_id: account, resource, response });
    if (!host.verifyResponse) return output;
    const sources = host.verifyResponse(verb, response, output, resource);
    return verb === 'discover' ? sources ?? refuse() : output;
  };
  const discover = async () => {
    const rows = await query('discover') as readonly Source[];
    if (rows.length > 100 || rows.some(row => row.account_id !== account ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(row.id))) return refuse();
    return rows.map(row => typeof row.label === 'string' ? row : { ...row, label: '' });
  };
  const inspect = host.inspection === 'absent' ? undefined :
    async (resource: Source) => await query('inspect', resource) as Inspection;
  const prepare = async (resource: Source, mode: 'add' | 'edit', inputs: Readonly<Record<string, string>>, priorHash?: string) => {
    const emails = fields.filter(m => release.spec.fields.some(f => f.field === m.field && f.type === 'email'));
    if (emails.length !== Object.keys(inputs).length || emails.some(({field}) =>
        !Object.hasOwn(inputs, field) || !/^[^@\s]+@[^@\s]+$/.test(inputs[field]))) return refuse();
    const read = operation('read');
    const declared = savedFields(release.spec, read);
    const sealed = fields.filter(m => declared.includes(m.field));
    if (sealed.some(m => !host.savedFields?.includes(m.field))) return refuse();
    const missing = fields.filter(m => !read.fields.includes(m.field));
    if (missing.length > 1 || missing.some(m => !operation('mint').fields.includes(m.field))) return refuse();
    const secret = missing[0];
    const replacement = host.replaceHash !== undefined;
    if (replacement && (mode !== 'edit' || !host.issue || !secret || fields.length !== 1 ||
      priorHash !== host.replaceHash || !/^[a-f0-9]{16}$/.test(host.replaceHash))) return refuse();
    const existing = secret ? await host.saved(resource, secret.field) : null;
    if (secret && !existing && mode !== 'add' && !replacement) return refuse();
    const approval: Approval | undefined = secret && !existing
      ? { request: describe('mint', resource), scopes: operation('mint').scopes }
      : undefined;
    const collect = async (
      authorized?: Approval, beforeIssue?: () => Promise<void>, beforeRead?: () => Promise<void>,
    ): Promise<readonly Value[]> => {
      if (!isDeepStrictEqual(authorized, approval) || (inspect && !(await inspect(resource)).ready)) return refuse();
      // Inspection can outlive the user's permission to perform the next read.
      if (inspect && beforeRead) await beforeRead();
      const values = await query('read', resource, inputs) as Readonly<Record<string, string>>;
      if (emails.some(({field}) => inputs[field] !== values[field])) return refuse();
      const credentials = new Map(await Promise.all(sealed.map(async ({ field }) => {
        host.check();
        const value = await host.saved(resource, field);
        host.check();
        if (!value || /[\r\n\0]/.test(value)) return refuse();
        return [field, value] as const;
      })));
      const issue = async () => {
        if (!approval || !secret || approval.request.method !== 'POST' ||
            !isDeepStrictEqual(describe('mint', resource), approval.request) ||
            await host.saved(resource, secret.field) !== null) return refuse();
        // Recheck destination authority after all reads and before even
        // recording an issuance intent. Never retry a denied preflight.
        if (beforeIssue) await beforeIssue();
        host.check();
        if (host.issue) return host.issue(resource, secret.field, approval.request);
        const response = await host.request(approval.request, 'issue');
        host.check();
        const output = invoke('mint', access, { phase: 'response', account_id: account, resource, response }) as Readonly<Record<string, string>>;
        const value = output[secret.field];
        await host.seal(resource, secret.field, value);
        return value;
      };
      const credential = approval ? await issue() : existing;
      try {
        host.check();
        return fields.map(m => {
          const value = m.field === secret?.field ? credential : credentials.get(m.field) ?? values[m.field];
          if (!value || /[\r\n\0]/.test(value)) return refuse();
          return { ...m, value };
        });
      } catch (error) {
        if (approval && credential) throw new CredentialStorageFailure('CREDENTIAL_ISSUED_NOT_STORED');
        throw error;
      }
    };
    return { approval, collect, sealed: !!existing };
  };
  return { method: 'api' as const, access: host.access, inputRules: host.inputRules ?? [], check: host.check, login: host.login, discover, inspect, prepare };
}
