import { test, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { withHarness } from '../helpers/pipedHarness';
import { privateDraft } from '../../src/connectors/privateDraft';
import { execute, type PrivateRuntime } from '../../src/connectors/privatePlan';
import { fixtureBinding, matchesSink } from './fixtureBinding';
import { testData } from '../connectorTestData';

type Sample = Readonly<{ service: string; field: string; variable: string; prefix: string }>;
const examples = testData<readonly Sample[]>('synthetic.json');
test('transfer fixtures cover raw and embedded values', () => {
  expect(examples.some(row => row.prefix === '')).toBeTrue();
  expect(examples.some(row => row.prefix.startsWith('https://'))).toBeTrue();
});
for (const example of examples) {
  test(example.service+' transfers a synthetic setting into a disposable Capy project',async()=>{
    await withHarness(async h => {
      const { prefix, ...request } = example;
      const encode = (token: string) => prefix + token;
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
