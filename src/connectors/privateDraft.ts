import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { generate, review, type Intent, type PrivateRuntime } from './privatePlan';

// Private, write-once data. A file never conveys authority. The trusted caller
// supplies the original choices and the authenticated grant on every execution.
export function privateDraft(root: string, intent: Intent, runtime: Pick<PrivateRuntime,'binding'|'isolation'>) {
  if (!isAbsolute(root)) throw new Error('SPEC_INVALID');
  const expected = review(generate(intent),runtime.binding,runtime.isolation);
  const {owner,organization,id,version} = expected.plan;
  const key = createHash('sha256').update(JSON.stringify([organization,owner,id,version])).digest('hex');
  const path = join(root,key+'.json');
  const requirePrivateRoot = () => {
    const info = lstatSync(root);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
      throw new Error('SPEC_INVALID');
    }
  };
  const load = () => {
    requirePrivateRoot();
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(file);
      if (!info.isFile() || info.size > 8192 || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
        throw new Error('SPEC_INVALID');
      }
      const raw = readFileSync(file,'utf8');
      if (raw !== JSON.stringify(expected.plan)) throw new Error('SPEC_CHANGED');
      const candidate = review(JSON.parse(raw),runtime.binding,runtime.isolation);
      if (candidate.hash !== expected.hash) throw new Error('SPEC_CHANGED');
      return candidate;
    } finally { closeSync(file); }
  };
  const save = () => {
    mkdirSync(root,{recursive:true,mode:0o700});
    requirePrivateRoot();
    writeFileSync(path,JSON.stringify(expected.plan),{flag:'wx',mode:0o600});
    return load();
  };
  return {save,load};
}
