import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type Details = Readonly<{
  service:'supabase'|'resend';
  destination:Readonly<{project_id:string;project_name:string;branch:string;protected:boolean;service:null}>;
  organization:string;
  runAs:Readonly<{id:string;name:string;email:string}>;
  connector?:string;
  message?:string;
  source?:string;
  variables?:readonly Readonly<{name:string;field:string;status?:'Saved'|'Unchanged'|'Not saved'}>[];
}>;

type Snapshot = Readonly<{
  phase:string;
  conflict?:Readonly<{projectName:string;branch:string;rows:readonly Readonly<{
    variable:string;type:string;pinned:string|null;local:string|null;remote:string|null;
  }>[]}>;
  accepted?:string|boolean;
  snapshot:Readonly<{
    connectorDetails?:Details;
    about:Readonly<{title:string;description:string}>;
    listing:Readonly<{title:string;description:string}>;
    turns:readonly Readonly<{id?:string;kind:string;secret?:boolean}>[];
    answered:Readonly<Record<string,unknown>>;
    end?:Readonly<{outcome:string;code?:string;summary?:Readonly<{saved?:readonly string[]}>}>;
  }>;
}>;
type Scenario = Readonly<{config:string;steps:readonly Snapshot[]}>;

test('offline Workbench capture is deterministic, sanitized and ends each real runner path',()=>{
  const root=mkdtempSync(join(tmpdir(),'connector-capture-'));
  try {
    const run=(file:string)=>{
      const path=join(root,file);
      execFileSync('node',[join(__dirname,'../../scripts/capture-connectors.cjs'),path],
        {cwd:root,env:{HOME:root,PATH:process.env.PATH,CAPY_API_URL:'http://127.0.0.1:1'}});
      return readFileSync(path,'utf8');
    };
    const text=run('a.json');
    expect(text===run('b.json')).toBeTrue();
    expect(text).not.toMatch(/SYNTHETIC_FIXTURE|TEST-ONLY|hello@mail|#k=|access_token|privateKey/);
    expect(text).not.toMatch(/ · \d+ conflicting variables?|Choose which versions to keep\./);
    const runs=JSON.parse(text) as readonly Scenario[];
    expect(new Set(runs.map(r=>r.config)).size).toBe(22);
    const steps=(id:string)=>runs.find(r=>r.config===id)!.steps;
    const result=(id:string)=>steps(id).at(-1)!.snapshot.end!;
    const details=(id:string,phase:string)=>steps(id).find(s=>s.phase===phase)!.snapshot.connectorDetails!;
    const context={
      organization:'Quill',runAs:{id:'user-fixture',name:'Alex Rivera',email:'alex@example.test'},
      destination:{project_id:'project-fixture',project_name:'quill-edge-api',branch:'development',protected:false,service:null},
    };
    for(const {config,steps:frames} of runs){
      const setup=config==='supabase-login-only'||config==='supabase-proposal';
      for(const {phase,snapshot} of frames){
        const data=snapshot.connectorDetails;
        if(setup){expect(data).toBeUndefined();continue;}
        expect(data).toMatchObject({...context,service:config.startsWith('resend-')?'resend':'supabase'});
        if(phase==='conflicts'||phase==='resolve'||phase==='confirm-sync'){
          expect(data?.connector).toBeUndefined();
          expect(data?.source).toBeUndefined();
          expect(data?.destination.project_name).toBe(frames.find(f=>f.phase==='conflicts')!.conflict!.projectName);
        }
        if(phase!=='result') expect(data?.variables?.some(v=>v.status!==undefined)).toBeFalsy();
        if(phase==='source'||phase==='domain') expect(data?.source).toBeUndefined();
        if(phase==='create'||phase==='reuse'||phase==='signin') expect(data?.variables).toBeUndefined();
      }
    }
    for(const service of ['Supabase','Resend']){
      const id=service.toLowerCase();
      expect(details(id+'-add','create')).toEqual({...context,service:id,
        connector:'Built-in '+service+' template',message:'Create a one-time connector from the built-in template.'});
      expect(details(id+'-unchanged','result').variables?.map(v=>v.status)).toEqual(['Unchanged']);
      expect(details(id+'-add','result').variables?.map(v=>v.status)).toEqual(['Saved','Saved']);
    }
    expect(details('supabase-edit','reuse')).toEqual({...context,service:'supabase',connector:'supabase-quill (version 1)',
      source:'quilldashboarddemoaa',message:'Verify this connector before continuing.'});
    expect(details('supabase-add','review')).toEqual({...context,service:'supabase',connector:'One-time Supabase connector',
      source:'Quill Dashboard (quilldashboarddemoaa)',message:'Add only the listed variables once.',variables:[
        {name:'PUBLIC_SUPABASE_URL',field:'Project URL'},
        {name:'PUBLIC_SUPABASE_PUBLISHABLE_KEY',field:'Existing publishable key'},
      ]});
    expect(details('supabase-dashboard','review').source).toBe('quilldashboarddemoaa');
    expect(details('supabase-expired','result').source).toBeUndefined();
    expect(details('resend-add','review').variables).toEqual([
      {name:'RESEND_API_KEY',field:'Existing sending key'},{name:'EMAIL_FROM_ADDRESS',field:'Sender address'}]);
    expect(details('resend-issue','review').variables?.[0].field).toBe('New domain-restricted sending key');
    expect(details('resend-issue','review').source).toBe('mail.example.test');
    expect(details('resend-missing-domain','result').source).toBeUndefined();
    for(const id of ['resend-declined','resend-issue-failed'])
      expect(details(id,'result').variables?.map(v=>v.status)).toEqual(['Not saved','Not saved']);
    for(const {steps} of runs){
      expect(steps.filter(s=>s.snapshot.end)).toHaveLength(1);
      const last=steps.at(-1)!.snapshot;
      expect(last.about.title).toBe(last.listing.title);
      expect(last.about.description).toBe(last.listing.description);
      const ids=last.turns.filter(t=>t.kind==='question'||t.kind==='provider-auth').map(t=>t.id);
      expect(new Set(ids).size).toBe(ids.length);
      for(const t of last.turns.filter(t=>t.secret)) expect(last.answered[t.id!]).toEqual({});
    }
    expect(steps('supabase-edit').map(s=>s.phase)).toEqual(['conflicts','resolve','resolve','confirm-sync','reuse','source','review','result']);
    expect(steps('supabase-stale').filter(s=>s.phase==='confirm-sync')).toHaveLength(2);
    for(const step of runs.flatMap(r=>r.steps)){
      if(!['conflicts','resolve','confirm-sync'].includes(step.phase)){
        expect(step.conflict).toBeUndefined();
        continue;
      }
      const table=step.conflict!;
      expect(table.projectName).toBe('quill-edge-api');
      expect(table.branch).toBe('development');
      expect(table.rows.map(row=>row.variable)).toEqual(['OTHER_SETTING','PUBLIC_SUPABASE_PUBLISHABLE_KEY']);
      for(const row of table.rows){
        expect(row.type).toBe('changed');
        for(const mark of [row.pinned,row.local,row.remote]) expect(mark).toMatch(/^•••[a-f0-9]{4}$/);
      }
    }
    const first=steps('supabase-edit')[0].conflict;
    for(const step of steps('supabase-edit').slice(1,4)) expect(step.conflict).toEqual(first);
    const [before,after]=steps('supabase-stale').filter(s=>s.phase==='confirm-sync').map(s=>s.conflict!.rows);
    expect(before.map(row=>row.remote)).not.toEqual(after.map(row=>row.remote));
    expect(before.map(row=>row.local)).toEqual(after.map(row=>row.local));
    expect(result('supabase-stale').outcome).toBe('succeeded');
    expect(result('supabase-stop').outcome).toBe('cancelled');
    expect(result('supabase-expired').code).toBe('CONVERSATION_EXPIRED');
    expect(result('supabase-signin-failed').code).toBe('SUPABASE_LOGIN_FAILED');
    expect(result('resend-issue-failed').code).toBe('RESEND_RECONCILE_KEYS');
    expect(result('resend-issue').summary?.saved).toEqual(['RESEND_API_KEY','EMAIL_FROM_ADDRESS']);
    expect(result('resend-unchanged').summary?.saved).toEqual([]);
    expect(result('resend-dns-pending').code).toBe('RESEND_DNS_PENDING');
    expect(result('resend-missing-key').code).toBe('RESEND_KEY_REQUIRED');
  } finally { rmSync(root,{recursive:true,force:true}); }
},30000);
