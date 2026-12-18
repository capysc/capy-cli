import { parseManifest, mapVariables, type Mapping } from './connectorManifest';
import { chooseAccess, dashboardKey, dashboardSource, offerDashboard, recoverSource, type Access } from './supabaseAccess';
import { chooseProject } from './selectSupabase';
import type { supabaseTool } from './supabaseTool';
import type { Provider } from './retrievalEngine';

export const supabaseManifest=parseManifest({
  format:1, service:'supabase', label:'Supabase', authentication:'tool_login',
  dependencies:['supabase@3.6.0'], hosts:['api.supabase.com','supabase.com'],
  operations:['discover','read'], outputs:[
    {field:'url',suffix:'SUPABASE_URL',type:'url',label:'Project URL'},
    {field:'publishable',suffix:'SUPABASE_PUBLISHABLE_KEY',type:'publishable',label:'Existing publishable key'},
  ],
});
export const mappings=(names:readonly string[])=>mapVariables(supabaseManifest,names);

type NativeTool=ReturnType<typeof supabaseTool>;
type Tool=Pick<NativeTool,'authenticate'|'read'> & Readonly<{
  usesApi?:()=>boolean;
  remoteAvailable?:()=>boolean;
  projects:()=>ReturnType<NativeTool['projects']>|Awaited<ReturnType<NativeTool['projects']>>;
}>;
export type SupabaseAccess=Access & Readonly<{tool:()=>Tool;retryTool:()=>Tool}>;
export const validSupabaseSource=(ref:string)=>/^[a-z0-9]{20}$/.test(ref);
export const supabaseProvider=(req:SupabaseAccess):Provider=>({
  manifest:supabaseManifest,
  validSource:validSupabaseSource,
  supports:plan=>plan.field==='publishable',
  async connect({run,deadline,expected,check,discover}) {
    const primary=req.tool();
    const access=primary.usesApi?.() ? 'cli' : await chooseAccess(run,deadline,req);
    if (!access) return null;
    await check();
    // Retry in a separate provider home. Never switch the approved source or
    // read with a different session from the one that listed the project.
    type Selection = Readonly<{tool:Tool|null; source:string|null}>;
    const select = async (tool:Tool|null,retried:boolean):Promise<Selection|null> => {
      if (!tool) {
        await discover();
        return {tool,source:await dashboardSource(run,deadline,expected)};
      }
      const available = await tool.projects();
      if (available === null && tool.remoteAvailable?.() === false) {
        await check();
        if (!await offerDashboard(run,deadline)) return null;
        await check();
        return select(null,retried);
      }
      // A declined or unverified challenge never triggers another auth route.
      if (available === null && !await tool.authenticate(run,deadline)) throw new Error('SUPABASE_LOGIN_FAILED');
      await check();
      const projects = available ?? await tool.projects();
      const eligible = projects?.filter(p=>!expected || p.ref === expected);
      if (!eligible?.length) {
        await check();
        const next = await recoverSource(run,deadline,expected,!!projects?.length,retried);
        if (!next) return null;
        await check();
        return select(next === 'retry' ? req.retryTool() : null,true);
      }
      await discover();
      return {tool,source:await chooseProject(run,eligible,deadline,'discover')};
    };
    const selection = await select(access === 'cli' ? primary : null,false);
    if (!selection) return null;
    if (!selection.source) return 'cancelled-discovery';
    const {tool,source}=selection;
    return {
      source,method:tool?.usesApi?.()?'api':tool?'cli':'dashboard',
      read:async (fields:readonly Mapping[])=>{
        const requested=fields.find(f=>f.field==='publishable');
        const key=!requested ? undefined : tool ? await tool.read(source,'publishable') :
          await dashboardKey(run,deadline,source,requested.variable);
        if (key && key.kind!=='value') throw new Error('SUPABASE_READ_FAILED');
        return Object.fromEntries(fields.map(({field})=>{
          if (field==='url') return [field,'https://'+source+'.supabase.co'];
          if (field!=='publishable' || !key || key.kind!=='value') throw new Error('SUPABASE_READ_FAILED');
          return [field,key.value];
        }));
      },
    };
  },
});
