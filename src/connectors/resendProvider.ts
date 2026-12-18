import { parseManifest, type Mapping } from './connectorManifest';
import { ask, protectedField } from './dashboardInput';
import { domainPattern, validSendingDomain } from '../conversation/dashboardValue';
import type { Provider } from './retrievalEngine';

export const resendManifest = parseManifest({
  format:1, service:'resend', label:'Resend', authentication:'client_sealed',
  dependencies:[], hosts:['resend.com'], operations:['discover','read'], outputs:[
    {field:'sending',suffix:'RESEND_API_KEY',type:'secret',label:'Existing sending key'},
    {field:'sender',suffix:'EMAIL_FROM_ADDRESS',type:'secret',label:'Sender address'},
  ],
});

export const validResendSource = validSendingDomain;
const unavailable = (code:string):never => { throw new Error(code); };

// A sending key cannot list domains. The user checks the active team and the
// sending status in Resend. Never request full access to automate this check.
export const resendProvider:Provider = {
  manifest:resendManifest, validSource:validResendSource, supports:()=>false,
  sourceLabel:'sending domain',
  dashboardNotice:'You confirm the team and verified sending domain. Capy cannot independently check DNS or key permissions. No DNS changes, new keys or email sends.',
  async connect({run,deadline,expected,check,discover,fields}) {
    const access = await ask(run,deadline,'connector',
      'Remote auth is unreachable for this Resend sign-in. Open resend.com/domains in your browser and check the sending team. Keep will only ask for the requested settings.',
      'method','^(dashboard|cancel)$',[
        {value:'dashboard',label:'I have the right team open'},
        {value:'cancel',label:'Cancel'},
      ]);
    if (access!=='dashboard') return null;
    await check();
    await discover();
    const ready = await ask(run,deadline,'discover',
      'Does Resend show '+(expected ?? 'the sending domain')+' as verified for sending?',
      'status','^(verified|missing|pending|cancel)$',[
        {value:'verified',label:'Verified for sending'},
        {value:'missing',label:'No sending domain yet',description:'Stop here. Add the intended domain in Resend with separate approval.'},
        {value:'pending',label:'DNS is pending or failed',description:'Stop here. Check the exact records in Resend and retry after verification.'},
        {value:'cancel',label:'Cancel'},
      ]);
    const stop = async (code:string,display:string) => {
      await run.send('turn',{v:1,turn:{kind:'display',id:'blocked-'+run.nextNumber,display:display+' No variables changed.'}});
      return unavailable(code);
    };
    if (ready==='missing') return stop('RESEND_DOMAIN_REQUIRED',
      'Choose a sending subdomain with its owner. Add it in Resend, then ask the DNS owner to publish the records shown there. Retry once sending is verified.');
    if (ready==='pending') return stop('RESEND_DNS_PENDING',
      'Compare the exact names, types and targets in Resend with your DNS provider. Leave existing mail routing intact. Retry once Resend verifies sending.');
    if (ready!=='verified') return 'cancelled-discovery';
    const source = expected ?? await ask(run,deadline,'discover',
      'Enter the verified sending domain in lowercase, without an address, URL or key.',
      'domain',domainPattern);
    if (!source) return 'cancelled-discovery';
    if (!validResendSource(source)) return unavailable('DASHBOARD_INPUT_INVALID');
    if (fields.some(f=>f.field==='sending')) {
      const key = await ask(run,deadline,'discover',
        'Do you already have the sending-only key restricted to '+source+'? Resend only shows a new token once. Do not enter it here.',
        'access','^(saved|missing|cancel)$',[
          {value:'saved',label:'I have the saved, domain-restricted key'},
          {value:'missing',label:'I need a new key',description:'Stop before creating or rotating any credentials.'},
          {value:'cancel',label:'Cancel'},
        ]);
      if (key==='missing') return stop('RESEND_KEY_REQUIRED',
        'Find the saved token in approved storage or request separate approval for a sending-only key restricted to '+source+'. The key list cannot recover it.');
      if (key!=='saved') return 'cancelled-discovery';
    }
    await check();
    const readField = async ({variable,field}:Mapping) => {
      await check();
      const sender = field==='sender';
      const find = sender
        ? {url:'https://resend.com/domains',line:'Enter the app’s plain sender address ending in @'+source+'. Leave out the display name.'}
        : {url:'https://resend.com/api-keys',line:'Enter the previously saved sending-only token for '+source+'. A key ID or masked preview will not work.'};
      const value = await protectedField(run,deadline,variable,'resend','resend-'+field,find);
      if (sender && !value.endsWith('@'+source))
        return unavailable('DASHBOARD_INPUT_INVALID');
      return [field,value] as const;
    };
    return {source,method:'dashboard',read:async requested=>{
      // One protected question at a time. Validate the sender before asking
      // for the key and return the complete batch only after both succeed.
      const read = async (remaining:readonly Mapping[]):Promise<Readonly<Record<string,string>>> => {
        if (!remaining.length) return {};
        const [field,value] = await readField(remaining[0]);
        return {[field]:value,...await read(remaining.slice(1))};
      };
      return read([...requested.filter(f=>f.field==='sender'),...requested.filter(f=>f.field==='sending')]);
    }};
  },
};
