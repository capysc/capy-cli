import { test, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { withHarness } from '../helpers/pipedHarness';
import { privateDraft } from '../../src/connectors/privateDraft';
import { execute, type PrivateRuntime } from '../../src/connectors/privatePlan';
import { fixtureBinding, matchesSink } from './fixtureBinding';

const examples = [
  { service:'press', field:'permit', variable:'PRINT_PERMIT', encode:(token:string) => token },
  { service:'archive', field:'ticket', variable:'ARCHIVE_DOWNLOAD',
    encode:(token:string) => 'https://library.example.invalid/books/preview?ticket=' + token },
] as const;
for (const example of examples) {
  test(example.service+' transfers a synthetic setting into a disposable Capy project',async()=>{
    await withHarness(async h => {
      const { encode, ...request } = example;
      const binding = {...fixtureBinding,...request,source:'synthetic'};
      const intent = {...binding,id:'fixture',version:1,templateRevision:'test-v1',
        constraints:{testOnly:true},preferences:{preferCli:false}} as const;
      const draft = privateDraft(join(h.root,'private'),intent,{binding,isolation:'test'});
      const reviewed = draft.save();
      const opaque = randomBytes(24).toString('hex');
      const value = encode(opaque);
      const runtime: PrivateRuntime = {
        binding,isolation:'test',decision:async()=>({...reviewed,status:'approved'}),
        transfer:async candidate=>{
          if (!matchesSink(h,candidate) || candidate.plan.field !== example.field) return 'refused';
          const added = await h.run(['add',candidate.plan.variable,'--json'],value);
          return added.code === 0 && JSON.parse(added.stdout).pushed &&
            !(added.stdout+added.stderr).includes(opaque) ? 'saved' : 'refused';
        },
      };
      expect(await execute(draft.load().plan,{...runtime,isolation:'unrestricted'})).toBe('TRANSFER_REFUSED');
      expect(h.pushCount()).toBe(0);
      expect(await execute(draft.load().plan,runtime)).toBe('SAVED');
      expect(h.pushCount()).toBe(1);
      const recovered = h.envValue(example.variable);
      expect(recovered === value).toBe(true);
      expect(JSON.stringify(h.requests()).includes(opaque)).toBe(false);
      expect(h.allFiles().some(([,bytes])=>bytes.includes(opaque))).toBe(false);
      expect(recovered === encode(randomBytes(24).toString('hex'))).toBe(false);
    });
  });
}
