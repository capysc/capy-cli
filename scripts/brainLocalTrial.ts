/** Run only in a disposable stack with SUPABASE_HOME and HOME isolated. */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDraft } from '../src/connectors/privateDraft';
import { execute } from '../src/connectors/privatePlan';
import { fixtureBinding, matchesSink } from '../tests/connectors/fixtureBinding';
import { withHarness } from '../tests/helpers/pipedHarness';

function requireCheck(ok: unknown, stage: string): asserts ok {
  if (!ok) throw new Error(stage);
}
const pairs = [
  ['API_URL', 'SUPABASE_URL'],
  ['PUBLISHABLE_KEY', 'SUPABASE_PUBLISHABLE_KEY'],
  ['SECRET_KEY', 'SUPABASE_SECRET_KEY'],
] as const;

async function trial() {
  const home = process.cwd();
  requireCheck(home.startsWith('/private/tmp/') && home === process.env.HOME, 'fixture');
  const result = spawnSync(process.argv[2], ['status','--output-format','json'], {
    env: { HOME: home, PATH: process.env.PATH, DO_NOT_TRACK: '1', SUPABASE_EXPERIMENTAL_STACK_ENABLED: '1', SUPABASE_HOME: join(home,'.supabase') },
    encoding: 'utf8', timeout: 60000,
  });
  requireCheck(result.status === 0, 'status');
  const values = JSON.parse(result.stdout).env;
  requireCheck(/^http:\/\/127\.0\.0\.1:\d+$/.test(values.API_URL), 'loopback');
  await withHarness(async h => {
    const names = pairs.map(([,name]) => name);
    writeFileSync(join(h.project,'client.js'), names.map(name=>'void process.env.'+name).join('\n'));
    const clean = (s: string) => pairs.every(([field]) => !s.includes(values[field]));
    for (const [field,name] of pairs) {
      const value = values[field];
      requireCheck(typeof value === 'string' && value.trim() && !/[\r\n]/.test(value), 'field');
      const binding = { ...fixtureBinding, service:'supabase',
        source:'native', field, variable:name } as const;
      const draft = privateDraft(join(h.root,'.private-fixture'),{ ...binding, id:'private-'+field, version:1, templateRevision:'v1',
        constraints:{testOnly:true}, preferences:{preferCli:false} },{binding,isolation:'test'});
      const approved = draft.save();
      const outcome = await execute(draft.load().plan,{
        binding, isolation:'test',
        decision: async () => ({...approved,status:'approved'}),
        transfer: async candidate => {
          if (!matchesSink(h,candidate) || candidate.plan.field !== field) return 'refused';
          const add = await h.run(['add',name,'--json'],value);
          return add.code === 0 && JSON.parse(add.stdout).pushed && clean(add.stdout+add.stderr) ? 'saved' : 'refused';
        },
      });
      requireCheck(outcome === 'SAVED' && h.envValue(name) === value, 'store');
    }
    const again = await h.run(['add',names[0],'--json'],values.API_URL);
    requireCheck(JSON.parse(again.stdout).code === 'ADD_VAR_EXISTS' && h.pushCount() === 3, 'retry');
    requireCheck(clean(JSON.stringify(h.requests())) && h.allFiles().every(([,bytes]) => clean(bytes.toString())), 'plaintext');
    const rest = await fetch(h.envValue(names[0])+'/rest/v1/', {
      headers:{apikey:h.envValue(names[1])!}, redirect:'error', signal:AbortSignal.timeout(15000),
    });
    requireCheck(rest.status === 200,'rest');
    console.log('Three piped writes recovered, duplicate refused, plaintext checks passed, local REST 200');
    const discovery = {services:[{name:'Supabase',variables:names,evidence:names.map((_,index)=>'client.js:'+(index+1))}],deployments:[]};
    const first = await h.run(['summary','--findings','-','--json'],JSON.stringify(discovery));
    const second = await h.run(['summary','--json']);
    const summary = JSON.stringify(JSON.parse(second.stdout).summary ?? {});
    console.log('Discovery',first.code, JSON.parse(first.stdout).code ?? 'done', second.code, JSON.parse(second.stdout).code ?? 'done');
    requireCheck(first.code === 0 && second.code === 0 && summary.includes('Supabase') && names.every(n=>summary.includes(n)), 'summary');
    console.log('Discovery findings reused');
  });
}
trial().catch(error => {
  const stages = ['fixture','status','loopback','field','store','retry','plaintext','rest','summary','output'];
  console.error('Failed', stages.includes(error?.message) ? error.message : 'unexpected');
  process.exit(1);
});
