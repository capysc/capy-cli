import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { privateDraft } from './privateDraft';
import { generate, type Intent, type Review } from './privatePlan';

export type Location = Readonly<Pick<Intent, 'organization'|'owner'|'project'|'branch'>>;
type Config = Readonly<{ base:string; serviceOrigin:string; localRoot:Buffer; location:Location; id:string }>;
const privateDir = (dir: string) => {
  mkdirSync(dir, {recursive:true,mode:0o700});
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error('STORAGE_UNAVAILABLE');
  return dir;
};
const read = (file: string) => {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 8192 || info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error('STORAGE_UNAVAILABLE');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
};
const safeId = (id: string) => /^[a-z][a-z0-9_-]{0,47}$/.test(id);

export function validateSupabase(intent: Intent) {
  if (!safeId(intent.id) || intent.version !== 1 || intent.service !== 'supabase' || intent.field !== 'publishable'
      || !/^[a-z0-9]{20}$/.test(intent.source) || !/^[a-f0-9]{64}$/.test(intent.templateRevision)
      || intent.constraints.testOnly === true) throw new Error('SCOPE_UNAVAILABLE');
  return generate(intent);
}

// This customer-controlled directory is never shared with the backend. A
// service-side record or a modified local draft alone cannot grant approval.
const scopeFor = (serviceOrigin:string, {owner,organization}:Location, id:string) =>
  JSON.stringify(['capy-private-connector-v1',serviceOrigin,owner,organization,id,1]);
const digest = (scope:string) => createHash('sha256').update(scope).digest('hex');

// Directory names and unsigned hints convey no authority. Reopen the exact
// signed intent, immutable plan and approval for this account and checkout.
export function findSupabase(config:Omit<Config,'id'>, names:readonly string[], expectedSource?:string) {
  const dir = privateDir(join(realpathSync(config.base),'connectors'));
  const candidates = readdirSync(dir,{withFileTypes:true}).flatMap(item => {
    if (!item.isDirectory() || !/^[a-f0-9]{64}$/.test(item.name)) return [];
    try {
      const path = privateDir(join(dir,item.name));
      const [payload] = JSON.parse(read(join(path,'intent')));
      const {id} = JSON.parse(payload);
      if (typeof id !== 'string' || !safeId(id) || digest(scopeFor(config.serviceOrigin,config.location,id)) !== item.name) return [];
      const store = localConnector({...config,id});
      const candidate = store.current();
      if (expectedSource !== undefined && candidate.plan.source !== expectedSource) return [];
      return store.approved(candidate) ? [{candidate,store}] : [];
    } catch { return []; }
  });
  // Prefer a matching mapping, then break ties deterministically. An explicit
  // human check is still required before using any of these sessions.
  const rank = (c:typeof candidates[number]) => Number(names.includes(c.candidate.plan.variable));
  return candidates.reduce<typeof candidates[number]|undefined>((best,current) =>
    !best || rank(current) > rank(best) || (rank(current) === rank(best) && current.candidate.id < best.candidate.id)
      ? current : best,undefined);
}

export function localConnector({base,serviceOrigin,location,localRoot,id}: Config) {
  if (!isAbsolute(base) || !safeId(id) || localRoot.length !== 32) throw new Error('STORAGE_UNAVAILABLE');
  const {owner,organization} = location;
  const scope = scopeFor(serviceOrigin,location,id);
  const dir = privateDir(join(privateDir(join(realpathSync(base),'connectors')),digest(scope)));
  const file = (name:string) => join(dir,name);
  const sign = (kind:string,payload:string) => createHmac('sha256',localRoot).update(JSON.stringify([scope,kind,payload])).digest();
  const create = (kind:string,payload:string) => writeFileSync(file(kind),
    JSON.stringify([payload,sign(kind,payload).toString('hex')]),{flag:'wx',mode:0o600});
  const load = (kind:string) => {
    const [payload,sig] = JSON.parse(read(file(kind)));
    if (typeof payload !== 'string' || typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)
      || !timingSafeEqual(sign(kind,payload),Buffer.from(sig,'hex'))) throw new Error('SPEC_CHANGED');
    return payload;
  };
  const exists = (name:string) => Boolean(lstatSync(file(name),{throwIfNoEntry:false}));
  const revoked = () => exists('revoked');
  const draft = (intent:Intent) => {
    const plan = validateSupabase(intent);
    if (plan.id !== id || plan.owner !== owner || plan.organization !== organization) throw new Error('SPEC_CHANGED');
    return privateDraft(dir,intent,{binding:{...plan,...location},isolation:'unrestricted'});
  };
  const persist = (intent:Intent) => {
    if (revoked()) throw new Error('DISCONNECTED');
    const result = draft(intent).save();
    create('intent',JSON.stringify(intent));
    return result;
  };
  const save = (intent:Intent) => {
    validateSupabase(intent);
    create('reserved','draft');
    return persist(intent);
  };
  const current = () => draft(JSON.parse(load('intent'))).load();
  const approved = (expected:Review) => !revoked() && exists('approved') && load('approved') === expected.hash && current().hash === expected.hash;
  const decision = async (expected:Review) => {
    const status = revoked() ? 'revoked' : approved(expected) ? 'approved' : 'draft';
    return {id,version:1,hash:expected.hash,status} as const;
  };
  const approve = async (expected:Review) => {
    if (revoked() || current().hash !== expected.hash) return false;
    if (!exists('approved')) create('approved',expected.hash);
    return approved(expected);
  };
  const toolHome = () => {
    const tool = privateDir(file('tool'));
    privateDir(join(tool,'.supabase'));
    return tool;
  };
  const home = (expected:Review) => {
    if (!approved(expected)) throw new Error('APPROVAL_REQUIRED');
    return toolHome();
  };
  // Before a draft exists only the selector can use this empty home. A
  // cancelled selection leaves no vendor token, approval or source record.
  const select = async (choose:(home:string)=>Promise<Intent|null>) => {
    create('reserved','select');
    try {
      if (revoked() || exists('tool') || exists('intent')) throw new Error('STORAGE_UNAVAILABLE');
      const selected = await choose(toolHome());
      return selected ? persist(selected) : null;
    } finally {
      if (!exists('intent') || revoked()) {
        rmSync(file('tool'),{force:true,recursive:true});
        rmSync(file('reserved'),{force:true});
      }
    }
  };
  const disconnect = () => {
    if (!exists('intent') && !exists('reserved')) throw new Error('NOT_FOUND');
    if (!revoked()) create('revoked','1');
    rmSync(file('tool'),{force:true,recursive:true});
  };
  return {save,select,current,approve,decision,approved,revoked,home,disconnect};
}
