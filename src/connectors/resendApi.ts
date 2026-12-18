import { validSendingDomain, validDashboardValue } from '../conversation/dashboardValue';

type Source = Readonly<{domain:string;domainId:string;name:string}>;
const identifier = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const stop = (code:string):never=>{throw new Error(code);};

// Use only on the customer runner. Keep and the project CLI never receive
// management credentials. Never follow redirects or retry a POST.
export function resendApi(token:string,source:Source,request:(url:string,init:RequestInit)=>Promise<Response>=fetch) {
  const {domain,domainId,name}=source;
  if (!validSendingDomain(domain) || !identifier.test(domainId) || !/^[a-z][a-z0-9-]{1,49}$/.test(name) ||
    !token || /\s/.test(token)) return stop('INVALID_RESEND_SCOPE');
  const call=async (path:string,body?:string)=>{
    try {
      const response=await request('https://api.resend.com/'+path,{
        method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(12000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','User-Agent':'Capy-Resend-Runner/1'},
        ...(body?{body}:{}),
      });
      if (!response.ok) return stop('RESEND_REFUSED');
      return await response.json() as Readonly<Record<string,unknown>>;
    } catch { return stop(body?'RESEND_ISSUANCE_UNCERTAIN':'RESEND_READ_FAILED'); }
  };
  const verify=async()=>{
    const record=await call('domains/'+domainId);
    if (record?.name!==domain || record.id!==domainId) return stop('RESEND_DOMAIN_MISMATCH');
    if (record.status!=='verified' || (record.capabilities as {readonly sending?:unknown}|undefined)?.sending!=='enabled') return stop('RESEND_DNS_PENDING');
    const keys=await call('api-keys?limit=100');
    if (!Array.isArray(keys?.data) || keys.has_more!==false ||
        keys.data.some((entry:unknown)=>!entry || typeof entry!=='object' || !('name' in entry)
          || typeof entry.name!=='string' || entry.name.toLowerCase()===name)) return stop('RESEND_RECONCILE_KEYS');
    return {domain,domainId,name};
  };
  const issue=async()=>{
    await verify();
    const result=await call('api-keys',JSON.stringify({name,permission:'sending_access',domain_id:domainId}));
    if (typeof result?.id!=='string' || !identifier.test(result.id) ||
       typeof result.token!=='string' || !validDashboardValue('resend-sending-1','RESEND_API_KEY',result.token))
      return stop('RESEND_ISSUANCE_UNCERTAIN');
    return result.token as string;
  };
  return {domain,verify,issue} as const;
}

// Bind the local runner's single request to the approval returned by its own
// child CLI. No remote event or user-provided URL can trigger an issuance.
export async function issueForGrant(api:ReturnType<typeof resendApi>,approved:unknown,expected:Readonly<{
  binding:Readonly<{owner:string;organization:string;project:string;branch:string}>;
  names:readonly string[];domain:string;sender?:string;
}>) {
  const {binding,names,domain,sender}=expected;
  const grant=approved as {readonly code?:string;readonly source?:string;readonly names?:unknown;readonly binding?:typeof binding};
  if (grant?.code!=='RESEND_ISSUE_APPROVED' || grant.source!==domain ||
      !grant.binding || !(['owner','organization','project','branch'] as const).every(k=>binding[k] && grant.binding?.[k]===binding[k]) ||
      JSON.stringify(grant.names)!==JSON.stringify(names) || names.length!==(sender?2:1) ||
      !names.some(n=>/(?:^|_)RESEND_API_KEY$/.test(n)) ||
      (sender!==undefined && (!names.some(n=>/(?:^|_)EMAIL_FROM_ADDRESS$/.test(n)) ||
        !validDashboardValue('resend-sender-1','EMAIL_FROM_ADDRESS',sender) || !sender.endsWith('@'+domain))))
    return stop('INVALID_RESEND_SCOPE');
  if (api.domain!==domain) return stop('INVALID_RESEND_SCOPE');
  const sending=await api.issue();
  return JSON.stringify({domain,sending,...(sender?{sender}:{})})+'\n';
}
