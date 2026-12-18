import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { withHarness } from '../helpers/pipedHarness';
import { fixtureBinding } from './fixtureBinding';

test('sealed Supabase add, wrong account recovery, cancellation, edit and unchanged read',async()=>{
  await withHarness(async h=>{
    const worker = join(__dirname,'retrievalFixture.cjs');
    const result = await h.run([h.home,h.project,JSON.stringify(fixtureBinding)],undefined,worker,
      {CAPY_GLOBAL_DIR_NAME:'.capy',CAPY_API_URL:h.apiUrl,CAPY_KEEP_ORIGIN:h.apiUrl});
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(h.pushCount()).toBe(2);
    const ref = 'a'.repeat(20);
    expect(h.envValue('PUBLIC_SUPABASE_URL')).toBe('https://'+ref+'.supabase.co');
    expect(h.envValue('PUBLIC_SUPABASE_PUBLISHABLE_KEY')).toBe('sb_publishable_fixture_original_value');
    expect(h.envValue('FIXTURE_SUPABASE_PUBLISHABLE_KEY')).toBe('sb_publishable_fixture_replacement');
    const text=readFileSync(join(h.project,'.capy','keep.lock'),'utf8');
    expect(h.allFiles().some(([,data])=>data.includes('sb_publishable_'))).toBeFalse();
    expect(text+JSON.stringify(h.requests())).not.toContain('sb_publishable_');
    const metadata = (name:string)=>JSON.parse(text).variables[name].find(
      (entry:{readonly branch:string})=>entry.branch===fixtureBinding.branch).connector;
    expect(metadata('PUBLIC_SUPABASE_URL')).toMatchObject({provider:'supabase',source:'url',account_id:ref,mode:'dashboard'});
    expect(metadata('PUBLIC_SUPABASE_PUBLISHABLE_KEY')).toMatchObject({source:'publishable',account_id:ref,mode:'dashboard'});
    expect(metadata('FIXTURE_SUPABASE_PUBLISHABLE_KEY')).toMatchObject({source:'publishable',account_id:ref});
    expect(metadata('FIXTURE_SUPABASE_PUBLISHABLE_KEY').mode).toBeUndefined();
  });
},20000);

test('greenfield CLI setup seals exactly two variables in a single push without saving an approval',async()=>{
  await withHarness(async h=>{
    const worker = join(__dirname,'retrievalFixture.cjs');
    const result = await h.run([h.home,h.project,JSON.stringify(fixtureBinding),'greenfield'],undefined,worker,
      {CAPY_GLOBAL_DIR_NAME:'.capy',CAPY_API_URL:h.apiUrl,CAPY_KEEP_ORIGIN:h.apiUrl});
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(h.pushCount()).toBe(1);
    const ref = 'a'.repeat(20);
    const text = readFileSync(join(h.project,'.capy','keep.lock'),'utf8');
    const {variables} = JSON.parse(text);
    expect(h.envValue('PUBLIC_SUPABASE_URL')).toBe('https://'+ref+'.supabase.co');
    expect(h.envValue('PUBLIC_SUPABASE_PUBLISHABLE_KEY')).toBe('sb_publishable_fixture_original_value');
    expect(variables.FIXTURE_SUPABASE_PUBLISHABLE_KEY).toBeUndefined();
    for (const [name,source] of [['PUBLIC_SUPABASE_URL','url'],['PUBLIC_SUPABASE_PUBLISHABLE_KEY','publishable']] as const) {
      const entries = variables[name].filter((entry:{readonly branch:string})=>entry.branch===fixtureBinding.branch);
      expect(entries).toHaveLength(1);
      expect(entries[0].connector).toMatchObject({provider:'supabase',source,account_id:ref});
      expect(entries[0].connector.mode).toBeUndefined();
    }
    expect(h.allFiles().some(([,data])=>data.includes('sb_publishable_'))).toBeFalse();
    expect(text+JSON.stringify(h.requests())).not.toContain('sb_publishable_');
  });
},20000);
