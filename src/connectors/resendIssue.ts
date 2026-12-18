import type { Location } from './localConnector';
import { validSendingDomain, validDashboardValue } from '../conversation/dashboardValue';
import { resendProvider } from './resendProvider';
import type { Provider } from './retrievalEngine';

type Grant=Readonly<{source:string;binding:Location;names:readonly string[]}>;
const refuse=():never=>{throw new Error('RESEND_RECONCILE_KEYS');};
export function issuedValues(raw:string,domain:string,withSender:boolean) {
  try {
    const data=JSON.parse(raw);
    if (!validSendingDomain(domain) || !data || Object.keys(data).length!==(withSender?3:2) || data.domain!==domain ||
        typeof data.sending!=='string' || !validDashboardValue('resend-sending-1','RESEND_API_KEY',data.sending) ||
        (withSender && (typeof data.sender!=='string' || !validDashboardValue('resend-sender-1','EMAIL_FROM_ADDRESS',data.sender)
          || !data.sender.endsWith('@'+domain)))) return refuse();
    return {sending:data.sending as string,...(withSender ? {sender:data.sender as string} : {})};
  } catch { return refuse(); }
}

// Only the locally launched parent can supply this channel. The CLI reports
// readiness once after approval. A failed handoff must be reconciled manually.
async function receive(grant:Grant,deadline:number):Promise<string> {
  if (process.stdin.isTTY || Date.now()>=deadline) return refuse();
  console.error(JSON.stringify({code:'RESEND_ISSUE_APPROVED',...grant}));
  const timeout=setTimeout(()=>process.stdin.destroy(),Math.min(deadline-Date.now(),45000));
  try {
    const input=process.stdin[Symbol.asyncIterator]();
    const read=async (prefix:string):Promise<string>=>{
      const next=await input.next();
      if (next.done) return refuse();
      const text=prefix+next.value.toString('utf8');
      if (text.length>2048 || Date.now()>=deadline) return refuse();
      return text.endsWith('\n') ? text : read(text);
    };
    return await read('');
  } catch { return refuse(); }
  finally { clearTimeout(timeout); process.stdin.pause(); }
}

export function issueResend(grant:Grant,read=receive,preflight:()=>Promise<void>=async()=>undefined):Provider {
  const {source,names}=grant;
  return {
    ...resendProvider,
    action:'Authorize the local runner to create one new sending-only Resend key restricted to '+source+
      ' and save the listed fields. No rotation, email or DNS changes.',
    async connect({run,fields,expected,check,discover,deadline}) {
      const sender=fields.some(f=>f.field==='sender');
      if (!validSendingDomain(source) || expected || run.state.purpose!=='add' ||
          !fields.some(f=>f.field==='sending') || fields.length!==(sender?2:1) ||
          fields.length!==names.length || fields.some((f,i)=>names[i]!==f.variable)) throw new Error('INVALID_VARIABLES');
      await check();
      await discover();
      return {source,method:'api',read:async ()=>{
        await check();
        await preflight();
        const raw=await read(grant,deadline);
        return issuedValues(raw,source,sender);
      }};
    },
  };
}
