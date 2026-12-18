import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { verifyTemplate } from '../commands/kbCommand';
import { canInstallSupabase, installSupabase } from './installSupabase';
import { findSupabase, type Location } from './localConnector';
import type { Review } from './privatePlan';
import type { Provider } from './retrievalEngine';
import { supabaseAvailable, supabaseTool } from './supabaseTool';
import { supabaseManifest, supabaseProvider, validSupabaseSource } from './supabaseProvider';

type Match=Readonly<{
  candidate:Review;
  store:Readonly<{approved:(candidate:Review)=>boolean;home:(candidate:Review)=>string}>;
}>;
type Scope=Readonly<{base:string;serviceOrigin:string;localRoot:Buffer;location:Location}>;
export type Builtin=Readonly<{
  manifest:Provider['manifest'];
  validSource:Provider['validSource'];
  verifyTemplate:(origin:string,token:string,revision:string)=>Promise<boolean>;
  find:(scope:Scope,names:readonly string[],expectedSource?:string)=>Match|undefined;
  provider:(temp:string,match:Match|undefined,valid:()=>Promise<boolean>)=>Provider;
}>;

// Only reviewed code is registered. Neither a manifest on disk nor a Brain
// response is allowed to introduce a binary, callback or live permission.
export const supabase:Builtin={
  manifest:supabaseManifest,validSource:validSupabaseSource,verifyTemplate,find:findSupabase,
  provider:(temp,match,valid)=>{
    const temporaryTool=(name:string)=>{
      const home=join(temp,name);
      mkdirSync(join(home,'.supabase'),{recursive:true,mode:0o700});
      return supabaseTool(home);
    };
    return supabaseProvider({
      valid,available:supabaseAvailable,canInstall:canInstallSupabase,install:installSupabase,
      tool:()=>match ? supabaseTool(match.store.home(match.candidate)) : temporaryTool('initial'),
      retryTool:()=>temporaryTool('retry'),
    });
  },
};
export const builtins:readonly Builtin[]=[supabase];
export const builtinFor=(service:unknown)=>builtins.find(b=>b.manifest.service===service);
