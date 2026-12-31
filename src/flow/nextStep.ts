import { OrganizationKey } from './record';

/** What an agent can do about each code a flow command prints. The code is the contract and this text is only help. */
const guide = 'Read capy flow guide, correct the command and run it again.';
const plan = 'Correct the plan file as capy flow guide describes, then start again.';
const connector = 'Correct the connector file against connectorExample in capy flow guide, then start again.';
const signIn = 'Ask the person to sign in to Capy on this computer (capy pair), then start again.';
const later = 'Capy could not be reached or was busy. Wait a few seconds and run the same command again.';
const project = 'Run capy info --json in the project’s folder and check its organization, project and branch, then start again.';
const over = 'This flow is over. If a save failed, check whether each variable was saved. Tell the person about every name in leftover, held or unconfirmed, since each may still exist at the provider. Then ask whether to start a new one.';
const unsure = 'It may have worked at the provider. If it was making a credential, repeat it with --again and Capy asks the person to delete the earlier one first. Otherwise look at the provider before you repeat it.';

const steps: Readonly<Record<string, string>> = {
  INVALID_FLOW_COMMAND: guide,
  INVALID_METHOD: 'Use GET, POST, PUT, PATCH or DELETE.',
  INVALID_BODY: 'Give --body valid JSON, and none with GET.',
  INVALID_WAIT: 'Give a whole number of seconds within the limit shown by --help.',
  INVALID_FLOW: 'Use the flow id that capy flow start or capy flow status printed.',
  FLOW_NOT_FOUND: 'Use the flow id that capy flow start or capy flow status printed.',
  FILE_UNAVAILABLE: 'Check that the file exists and can be read, then run the command again.',
  INVALID_PLAN: plan, DUPLICATE_PLAN_MEMBER: plan, UNSUPPORTED_PLAN_VERSION: plan, INVALID_VARIABLES: plan, INVALID_STEPS: plan, INVALID_PLAN_FIND: plan,
  INVALID_SAVE_FROM: 'Write every entry in save as {"name":"VARIABLE","from":"NAME"}. from is the provider’s own name for the thing, in plain text of up to 80 characters, or null if no provider gave it. It is not the variable’s name.',
  INVALID_SAVED_KEY: 'Write savedKey as {"service":"SERVICE","label":"LABEL","environment":"live"}. environment is live, sandbox or null. The label has only letters, digits and single spaces, up to 60. connector must be null. keyVariable names the entry in save that gets the key in the project too, and is only for a connector with key.projectCopy. Without keyVariable, save must have exactly one entry.',
  KEY_NOT_ALLOWED: 'Only a provider whose connector.auth is org_key in capy flow guide SERVICE, with this environment in connector.key.environments, can have its key saved for the organization or copied from it. Use a listed environment. If connector.auth is anything else, or connector is null, leave savedKey out and save the value in the project.',
  KEY_NOT_FOR_PROJECTS: 'Only the organization keeps this provider’s key. A project can get a copy only when connector.key.projectCopy is true in capy flow guide SERVICE. If savedKeys lists a key that fits, there is nothing to save. Otherwise leave out keyVariable, put exactly one entry in save, and start again.',
  SAVED_KEY_EXISTS: 'The organization already has a saved key with this label. Use that one, choose another label, or replace it with action edit if the person asks for that.',
  SAVED_KEY_NOT_FOUND: 'Use a service, label and environment exactly as savedKeys in capy flow guide SERVICE lists them.',
  PAGE_NAME_REQUIRED: 'Run it again with --page-name and a short description of the page where the person finds the key.',
  SAVED_KEY_NOT_ALLOWED: 'This flow saves a key for the organization. Get the key from the person with capy flow enter.',
  SAVED_KEY_FAILED: 'The project has every variable in saved, but the key wasn’t saved for the organization. Tell the person. organizationKey and reason say what happened.',
  SYSTEM_STORE_ADMIN_ONLY: 'Only an organization owner or admin can use saved keys. Tell the person to ask one of them to do this.',
  INVALID_CONNECTOR: connector,
  CLI_UPDATE_REQUIRED: 'This version of Capy is too old for the connector that Capy has for this provider. Ask the person to update Capy, then start again.',
  CONNECTOR_AUTH_INVALID: 'Set auth in the connector file to oauth, provider_cli or org_key, then start again.',
  CONNECTOR_AUTH_MISMATCH: 'The connector file has to do what its auth says. oauth needs addresses, signIn, signOut, headers and show: signIn opens the provider’s page and holds a code, a later request sends that code, and every {name} in headers comes from that request or a later one. provider_cli needs tool and show, and may have api. org_key needs only key. Remove what belongs to another type, then start again.',
  CONNECTOR_MISMATCH: 'Make the connector’s id and version in the plan match the connector, then start again.',
  CONNECTOR_KEY_ONLY: 'Nobody signs in with this connector. Put "connector":null in the plan, and use a saved key or save one as capy flow guide describes.',
  CONNECTOR_NOT_FOUND: 'Write a connector as capy flow guide describes and pass it with --connector.',
  CONNECTOR_NOT_APPROVED: 'An organization owner or admin has to approve the connector in Keep. Tell the person, then start again.',
  CONNECTORS_UNAVAILABLE: later, DRAFT_UNAVAILABLE: later, NETWORK_ERROR: later, CONVERSATION_UNAVAILABLE: later,
  CONVERSATION_RATE_LIMITED: later, CONVERSATION_LEASE_INVALID: later, CONVERSATION_READ_FAILED: later,
  NOT_SIGNED_IN: signIn, ORG_KEYS_MISSING: signIn, AUTH_FAILED: signIn,
  PROJECT_REQUIRED: project, PROJECT_CHANGED: project,
  SECRETS_CONFLICT: 'This folder and Capy disagree about a variable this flow can’t settle. Ask the person to run capy in the project’s folder and choose, then start again.',
  VARIABLE_MISSING: 'Use action add in the plan for a variable that doesn’t exist yet, then start again.',
  VARIABLE_NOT_IN_PLAN: 'Save only the variables in the plan, each once.',
  VALUES_INCOMPLETE: 'Every variable in the plan needs a value. Fetch each credential with --save, get what the person has to give with capy flow enter, and give each other one with --value. Leave out of --value every name that entered lists.',
  SECRET_IN_VALUE: 'Never pass a secret with --value. Let Capy receive it with capy flow fetch and --save, or from the person with capy flow enter.',
  SECRET_HAS_VALUE: 'Capy already holds this variable, from the provider or the person. Run save again without its --value.',
  CODE_TOO_LONG: 'Shorten the file given with --code and save again.',
  NO_PROVIDER_SIGN_IN: 'Nobody signed in to a provider in this flow. If entered or copied names the variable, go on to capy flow save. Otherwise get the value with capy flow enter, or capy flow copy for a saved key.',
  ADDRESS_NOT_ALLOWED: 'Use only the addresses listed in the connector.',
  REQUEST_NOT_ALLOWED: 'Send only the requests listed in connector.api.requests, each with exactly that method, path and query. A * stands for one part of the path.',
  TOOL_SIGN_IN_NOT_FOUND: 'connector.api.token does not name the place where this tool keeps its sign-in. Nothing was sent. ' + connector,
  USE_FLOW_EXEC: 'This provider is reached through its own tool. Use capy flow exec.',
  USE_FLOW_FETCH: 'This provider is reached with requests. Use capy flow fetch.',
  TOOL_NOT_ALLOWED: 'Use the tool named in connector.tool.',
  COMMAND_NOT_ALLOWED: 'Use only the commands and options listed in connector.tool.run.',
  TOOL_NOT_AVAILABLE_HERE: 'The connector has no copy of the provider’s tool for this kind of computer.',
  TOOL_DOWNLOAD_FAILED: 'Capy could not download the provider’s tool. Check the network.',
  TOOL_CHANGED: 'The provider’s tool is not the copy the approved connector names, so Capy did not run it. Tell the person.',
  UNKNOWN_STEP: 'Use a step id from the plan.',
  STEP_ALREADY_PASSED: 'Use the current step or a later one. capy flow status shows them.',
  STEP_NOT_DONE: 'Give a result only for the current step or one that succeeded.',
  CREDENTIAL_NAME_REQUIRED: 'This makes something new. Give --made with --save, and neither without the other.',
  CREDENTIAL_NOT_NEW: 'This only reads what already exists. Leave out --made.',
  CREDENTIAL_ALREADY_HELD: 'This flow already holds one of these credentials. Ask only for the others.',
  CREDENTIAL_UNCONFIRMED: unsure, REPLY_UNCONFIRMED: unsure,
  SAVED_FIELD_MISSING: 'The value was not in that field. Pick the right name from fields and repeat the request. If it made a credential, add --again.',
  PROVIDER_REFUSED: 'The provider refused it. Check the request or command against its docs, and look up whether this account has what the app needs. If it doesn’t, run capy flow sign-in.',
  ACCOUNT_CHANGED: 'The person signed in with another account. Look up again what you need from the provider, then repeat the command.',
  ACCOUNT_IN_USE: 'This flow already made a credential in this account, so it can’t switch to another one. If the account is wrong, ask the person to stop the flow in Keep, tell them to delete every name in held at the provider, then start a new flow.',
  ACCOUNT_NOT_CHANGED: 'The new sign-in didn’t work, so the first account is still signed in. Run capy flow sign-in to ask the person again.',
  FLOW_ALREADY_OPEN: 'Another flow is open in this folder. Carry on with it, or ask the person to stop it in Keep.',
  FLOW_NOT_READY: 'Run capy flow wait until the status is ready, then run the command again.',
  DECLINED: over, FLOW_ENDED: over, FLOW_EXPIRED: over, FLOW_STOPPED: over, CONVERSATION_NOT_OPENED: over, CONVERSATION_REMOVED: over,
  CONVERSATION_ENDED: over, CONVERSATION_EXPIRED: over, SIGN_IN_FAILED: over, SIGN_IN_NOT_COMPLETED: over,
};
const otherwise = 'Run capy flow status. If the flow is still open, carry on with it. If it has ended, check what was saved and tell the person about every name in leftover, held or unconfirmed before you start a new one.';

const again = 'If they still want it kept for other projects, start a flow with only the key: the same savedKey and action, one entry in save, and no keyVariable.';
const organizationHas: Readonly<Record<OrganizationKey, string>> = {
  [OrganizationKey.Saved]: '', [OrganizationKey.Replaced]: '',
  [OrganizationKey.NotSaved]: 'The project has every variable in saved, but the organization didn’t get this key. Tell the person.',
  [OrganizationKey.NotReplaced]: 'The project has every variable in saved, but the organization didn’t get the new key. Tell the person.',
};
/** What to do about the organization's key, by why it wasn't saved. For any other reason, the same flow can be tried again. */
const keyReasons: Readonly<Record<string, string>> = {
  SAVED_KEY_EXISTS: 'Someone saved another key with this label during the flow. Ask the person whether to keep that one, replace it with action edit, or save this one under another label with action add. For either save, put only the key in the flow: one entry in save, and no keyVariable.',
  SAVED_KEY_NOT_FOUND: 'The organization no longer has a saved key with this label and environment. Run capy flow guide SERVICE to see savedKeys. If the person still wants it kept, start a flow with only the key: action add, a label that isn’t in savedKeys, one entry in save, and no keyVariable.',
  SYSTEM_STORE_ADMIN_ONLY: steps.SYSTEM_STORE_ADMIN_ONLY,
};
const keyStep = (organizationKey: OrganizationKey, reason: unknown) =>
  organizationHas[organizationKey] + ' ' + (typeof reason === 'string' && Object.hasOwn(keyReasons, reason) ? keyReasons[reason] : again);

/** `ended` comes from the flow's own record. An ended flow takes no more commands, so nothing may say to repeat one. */
/** `failedKey` is there when the project was saved and the organization didn't get the key, so everything else about the flow is done. */
export const nextStep = (code: string, ended = false, failedKey?: Readonly<{ organizationKey?: OrganizationKey; reason?: unknown }>): string => {
  if (code === 'SAVED_KEY_FAILED' && failedKey?.organizationKey) return keyStep(failedKey.organizationKey, failedKey.reason);
  const step = Object.hasOwn(steps, code) ? steps[code] : otherwise;
  if (!ended) return step;
  return [later, over, otherwise, unsure].includes(step) ? over : step + ' ' + over;
};
