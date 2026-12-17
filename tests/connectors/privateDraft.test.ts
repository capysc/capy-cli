import { test, expect } from 'bun:test';
import { mkdtempSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { privateDraft } from '../../src/connectors/privateDraft';
import { execute, type PrivateRuntime } from '../../src/connectors/privatePlan';

test('immutable private versions stay scoped to the original answers, even on disk',async()=>{
  const root = mkdtempSync(join(tmpdir(),'connector-draft-'));
  try {
    const intent = {owner:'one',organization:'org',project:'example',branch:'test',service:'custom',
      field:'CLIENT',variable:'CLIENT_ID',source:'local',id:'sample',version:1,templateRevision:'v1',
      constraints:{testOnly:true},preferences:{preferCli:false}} as const;
    const runtime: PrivateRuntime = {binding:intent,isolation:'test',decision:async()=>null,transfer:async()=>'saved'};
    const draft = privateDraft(root,intent,runtime);
    const saved = draft.save();
    expect(draft.load()).toEqual(saved);
    expect(draft.save).toThrow();
    expect(await execute(saved.plan,runtime)).toBe('APPROVAL_REQUIRED');
    const other = {...intent,owner:'two'};
    expect(privateDraft(root,other,{...runtime,binding:other}).load).toThrow();
    expect(()=>privateDraft(root,other,runtime)).toThrow();
    const path = join(root,readdirSync(root)[0]!);
    writeFileSync(path,JSON.stringify({...saved.plan,constraints:{testOnly:false}}));
    expect(draft.load).toThrow('SPEC_CHANGED');
  } finally { rmSync(root,{recursive:true,force:true}); }
});
