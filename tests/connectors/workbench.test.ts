import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type Snapshot = Readonly<{
  phase:string;
  conflict?:Readonly<{projectName:string;branch:string;rows:readonly Readonly<{
    variable:string;type:string;pinned:string|null;local:string|null;remote:string|null;
  }>[]}>;
  accepted?:string|boolean;
  snapshot:Readonly<{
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
    const runs=JSON.parse(text) as readonly Scenario[];
    expect(new Set(runs.map(r=>r.config)).size).toBe(22);
    const steps=(id:string)=>runs.find(r=>r.config===id)!.steps;
    const result=(id:string)=>steps(id).at(-1)!.snapshot.end!;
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
