// Fictional release data for pure validation. No installation or grant.
import { readProfiles, type OAuth, type Terminal } from '../../../src/portable/transportPolicy';
import project from './plan-supabase-spec.json';
import mail from './plan-resend-spec.json';

export const base = 'https://api.example.test';
export const terminal = {
  id: 'desk', protocol: 'terminal-pairing', provider: 'paper', tool: 'paperctl', exact: '7.8.9',
  endpoint: base + '/pair', sessionParam: 'ticket', publicKeyParam: 'key', params: { app: 'Paper' },
  resource: 'project', discover: ['desk:list'], read: ['desk:embed'],
  exposure: 'public', types: ['url','publishable'],
  cli: {
    login: ['authorize','--offline'], discover: ['desk','list'], read: ['embed','--desk={resource}'],
    source: { ids: ['desk'], idPattern: '^doc-[0-9]{3}$', account: 'owner', label: 'title', accountLabel: 'company' },
    outputs: {
      url: { template: 'https://desk.example.test/{resource}' },
      publishable: { match: { category: 'browser' }, key: 'value', pattern: '^open_[a-z]{12}$' },
    },
  },
} as const satisfies Terminal;
export const oauth = {
  id: 'relay', protocol: 'oauth-pkce', provider: 'parcel', tool: mail.tools[0].name, exact: mail.tools[0].exact,
  endpoint: base + '/consent', scope: 'dispatch', resource: 'domain',
  discover: ['zone:list'], inspect: ['zone:status'], read: ['zone:get'], types: ['email','text'], exposure: 'server',
  issuance: { scopes: ['zone:permit'] },
  cli: {
    login: [base + '/clients',base + '/exchange',base + '/end',base + '/keys','dispatch','org.code','org_id'],
    labels: { 'org.code': 'org.title', org_id: 'org_title' },
    requests: { discover: base + '/names', inspect: base + '/check/{resource}', read: base + '/names/{resource}' },
    source: {
      ids: ['zone'], idPattern: '^zone-[0-9]+$', label: 'host', list: 'items', envelope: { complete: true },
      required: { 'features.send': true }, detail: { kind: 'entry' }, ready: { verified: true },
    },
    issuance: {
      url: base + '/permit', body: { title: '{label}', action: 'send', zone: '{resource}' }, result: 'credential',
      replacement: { field: 'sending', operation: 'issue' },
    },
  },
} as const satisfies OAuth;

const oldTerminal = {
  ...terminal, id: 'previous', tool: project.tools[0].name, exact: project.tools[0].exact,
  discover: ['read'], read: ['read'], legacy: { service: project.service, panel: 'access.' + project.service },
};
export const oldOAuth = {
  ...oauth, id: 'letters', discover: ['read'], inspect: ['read'], read: ['read'], issuance: { scopes: ['read'] },
  legacy: { service: mail.service },
};
export const profiles = readProfiles({ version: 1, profiles: [oldTerminal, oldOAuth, terminal, oauth] });
