// Two independent, synthetic package declarations. No executable handlers,
// real accounts, or installed grants. The fixtures exercise old plan forms.
const base = { connector: 2, hosts: ['api.example.test'] };
const steps = (title: string, panel: string) => [
  { id: 'find', title: 'Review the source', panels: ['connector.select','connector.review'] },
  { id: 'connector', title, panels: [panel] },
];
const finish = [
  { id: 'refine', title: 'Review this application’s settings', panels: ['mapping.confirm'] },
  { id: 'save', title: 'Store the settings', panels: [] },
];

export const printShop = {
  ...base, id: 'postcards', service: 'postcards', label: 'Postcards', version: 4,
  tools: [{ name: 'oauth-pkce', exact: '1.0.0' }],
  access: [{ id: 'oauth', method: 'api', auth: 'tool_login', tool: 'oauth-pkce' }],
  resources: [{ id: 'domain', label: 'Print shop' }],
  fields: [
    { field: 'zone', label: 'Region', exposure: 'server', type: 'text' },
    { field: 'contact', label: 'Proof reviewer', exposure: 'server', type: 'email' },
    { field: 'permit', label: 'Print permit', exposure: 'server', type: 'secret' },
  ],
  operations: ['discover','inspect','read','mint'].map(verb => ({
    id: verb === 'mint' ? 'authorize' : verb, verb, resource: 'domain', access: ['oauth'],
    fields: verb === 'mint' ? ['permit'] : verb === 'read' ? ['zone','contact'] : [],
    scopes: [verb === 'mint' ? 'print:grant' : 'read'],
  })),
};
export const printPlan = {
  connector: 'postcards@4', version: 1,
  bind: { zone: 'PRESS_REGION', contact: 'PROOF_REVIEWER', permit: 'PRINT_PERMIT' },
  steps: [
    ...steps('Open the print queue', 'access.oauth-pkce'),
    { id: 'discover', title: 'Check the print shop', inputs: ['domain'],
      panels: ['select','requirements.confirm','configuration.confirm'] },
    { id: 'contact', title: 'Choose a proof reviewer', panels: ['text'], inputs: ['contact'] },
    { id: 'authorize', title: 'Request a print permit', panels: ['issue.confirm'] },
    ...finish,
  ],
};

const access = [
  { id: 'api', method: 'api', auth: 'ambient' },
  { id: 'cli', method: 'cli', auth: 'tool_login', tool: 'sketchctl' },
  { id: 'browser', method: 'browser', auth: 'none' },
];
export const studio = {
  ...base, id: 'sketchpad', service: 'sketchpad', label: 'Sketchpad', version: 8,
  tools: [{ name: 'sketchctl', exact: '2.4.7' }], access,
  resources: [{ id: 'project', label: 'Sketch collection' }],
  fields: [
    { field: 'origin', label: 'Preview server', exposure: 'public', type: 'url' },
    { field: 'embed', label: 'Embed code', exposure: 'public', type: 'publishable' },
  ],
  operations: ['discover','read'].map(verb => ({
    id: verb === 'discover' ? 'collections' : 'preview', verb, resource: 'project',
    access: access.map(a => a.id), fields: verb === 'read' ? ['origin','embed'] : [], scopes: ['read'],
  })),
};
export const previewPlan = {
  connector: 'sketchpad@8', version: 1,
  bind: { origin: 'VITE_GALLERY_BASE', embed: 'PUBLIC_SKETCH_EMBED' },
  steps: [
    ...steps('Pair the sketch tool', 'access.sketchpad'),
    { id: 'discover', title: 'Select a collection', inputs: ['project'], panels: ['select','configuration.confirm'] },
    ...finish,
  ],
};
