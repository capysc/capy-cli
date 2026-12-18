import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, createWriteStream, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { getGlobalCapyDir } from '../config/globalConfig';

// Official @supabase/cli-{platform}-arm64 3.6.0 packages. Verify the entire
// archive before invoking tar, then pin the one executable at every use.
const pins = {
  darwin: { size:119481648, sha256:'3c1fd3e4a828be85b775eacf38533f97bb4c5c60d3719cd904d8b6de5a2a8d19',
    bytes:54160112, sha512:'LRby/UerxYMIeEo4gJoC92Bef9ed2UujUlRFRKDjyAL4po0+ssb/4n9pkumOCk9x4Tip4paeHR1etSric8EZhQ==' },
  linux: { size:144428024, sha256:'f714710699da82391fb5fd6c165c7992c656299553dcf8c025eebad2716f54f0',
    bytes:67419144, sha512:'KGkesHJkPxr6/zP9+AIefG/nrHGO+gG44vMP8N/yq21K8/eucmNwYv8zWp/LsVCZUAP3qndaD3/SrgmZjFvK2g==' },
} as const;
const platform = process.arch === 'arm64' && (process.platform === 'linux' || process.platform === 'darwin') ? process.platform : null;
const directory = () => join(getGlobalCapyDir(),'tools');
const target = () => join(directory(),'supabase-3.6.0');
const trusted = (path:string) => {
  const pin = platform && pins[platform];
  if (!pin || !isAbsolute(path)) return false;
  const info = lstatSync(path,{throwIfNoEntry:false});
  return !!info && info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o022) &&
    info.size === pin.size && createHash('sha256').update(readFileSync(path)).digest('hex') === pin.sha256;
};
export const executable = () => trusted(target()) && (lstatSync(target()).mode & 0o100) ? target() : null;
export function canInstallSupabase() {
  if (!platform || !isAbsolute(directory())) return false;
  const info = lstatSync(directory(),{throwIfNoEntry:false});
  return !info || (info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022) &&
    !lstatSync(target(),{throwIfNoEntry:false}));
}

// Only called after the explicit install answer. No npm lifecycle scripts,
// system PATH changes, replacement of an existing file or project dependencies.
export async function installSupabase(deadline:number,valid:()=>Promise<boolean>):Promise<boolean> {
  if (!platform || !canInstallSupabase() || !await valid() || !(Date.now()<deadline)) return false;
  const pin = pins[platform];
  const name = 'cli-'+platform+'-arm64';
  mkdirSync(directory(),{recursive:true,mode:0o700});
  const dir = mkdtempSync(join(directory(),'.install-'));
  const archive = join(dir,'package.tgz');
  const file = join(dir,'supabase');
  try {
    const signal = AbortSignal.timeout(Math.max(1,Math.min(90000,deadline-Date.now())));
    const response = await fetch('https://registry.npmjs.org/@supabase/'+name+'/-/'+name+'-3.6.0.tgz',
      {redirect:'error',credentials:'omit',signal});
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) !== pin.bytes) return false;
    await pipeline(response.body,createWriteStream(archive,{flags:'wx',mode:0o600}),{signal});
    if (lstatSync(archive).size !== pin.bytes || createHash('sha512').update(readFileSync(archive)).digest('base64') !== pin.sha512) return false;
    const result = spawnSync('/usr/bin/tar',['-xzf',archive,'--strip-components=2','package/bin/supabase'],
      {cwd:dir,env:{PATH:'/usr/bin:/bin'},stdio:'ignore',timeout:20000});
    if (result.status !== 0 || !trusted(file) || !await valid() || Date.now() >= deadline || !canInstallSupabase()) return false;
    chmodSync(file,0o700);
    linkSync(file,target());
    return executable() !== null;
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
