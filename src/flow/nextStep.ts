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
  INVALID_PLAN: plan, DUPLICATE_PLAN_MEMBER: plan, UNSUPPORTED_PLAN_VERSION: plan, INVALID_VARIABLES: plan, INVALID_STEPS: plan,
  INVALID_CONNECTOR: connector, CONNECTOR_MISMATCH: 'Make the connector’s id and version in the plan match the connector, then start again.',
  CONNECTOR_NOT_FOUND: 'Write a connector as capy flow guide describes and pass it with --connector.',
  CONNECTOR_NOT_APPROVED: 'An organization owner or admin has to approve the connector in Keep. Tell the person, then start again.',
  CONNECTORS_UNAVAILABLE: later, DRAFT_UNAVAILABLE: later, NETWORK_ERROR: later, CONVERSATION_UNAVAILABLE: later,
  CONVERSATION_RATE_LIMITED: later, CONVERSATION_LEASE_INVALID: later, CONVERSATION_READ_FAILED: later,
  NOT_SIGNED_IN: signIn, AUTH_FAILED: signIn,
  PROJECT_REQUIRED: project, PROJECT_CHANGED: project,
  VARIABLE_EXISTS: 'Use action edit in the plan to replace a variable that already exists, then start again.',
  VARIABLE_MISSING: 'Use action add in the plan for a variable that doesn’t exist yet, then start again.',
  VARIABLE_NOT_IN_PLAN: 'Save only the variables in the plan, each once.',
  VALUES_INCOMPLETE: 'Every variable in the plan needs a value. Fetch each credential with --save, get what the person has to give with capy flow enter, and give each other one with --value.',
  SECRET_IN_VALUE: 'Never pass a secret with --value. Let Capy receive it with capy flow fetch and --save, or from the person with capy flow enter.',
  CODE_TOO_LONG: 'Shorten the file given with --code and save again.',
  NO_PROVIDER_SIGN_IN: 'Nobody signed in to a provider in this flow. If entered names the variable, go on to capy flow save. Otherwise get the value with capy flow enter.',
  SECRET_VALUE_MOVED: 'The value the person picked has changed since. Ask again with capy flow enter.',
  VALUE_UNAVAILABLE: 'Capy could not read the value the person picked. Ask again with capy flow enter, and tell the person to pick another or type it.',
  ADDRESS_NOT_ALLOWED: 'Use only the addresses listed in the connector.',
  UNKNOWN_STEP: 'Use a step id from the plan.',
  STEP_ALREADY_PASSED: 'Use the current step or a later one. capy flow status shows them.',
  CREDENTIAL_NAME_REQUIRED: 'Give --made with --save, and neither without the other.',
  CREDENTIAL_ALREADY_HELD: 'This flow already holds one of these credentials. Ask only for the others.',
  CREDENTIAL_UNCONFIRMED: unsure, REPLY_UNCONFIRMED: unsure,
  SAVED_FIELD_MISSING: 'The provider made it, but not in that field. Pick the right name from fields and repeat the request with --again.',
  PROVIDER_REFUSED: 'The provider refused the request. Check the request against its API docs and the status.',
  FLOW_ALREADY_OPEN: 'Another flow is open in this folder. Carry on with it, or ask the person to stop it in Keep.',
  FLOW_NOT_READY: 'Run capy flow wait until the status is ready, then run the command again.',
  DECLINED: over, FLOW_ENDED: over, FLOW_EXPIRED: over, FLOW_STOPPED: over, CONVERSATION_NOT_OPENED: over, CONVERSATION_REMOVED: over,
  CONVERSATION_ENDED: over, CONVERSATION_EXPIRED: over, SIGN_IN_FAILED: over, SIGN_IN_NOT_COMPLETED: over,
};
const otherwise = 'Run capy flow status. If the flow is still open, carry on with it. If it has ended, check what was saved and tell the person about every name in leftover, held or unconfirmed before you start a new one.';

/** `ended` comes from the flow's own record. An ended flow takes no more commands, so nothing may say to repeat one. */
export const nextStep = (code: string, ended = false): string => {
  const step = Object.hasOwn(steps, code) ? steps[code] : otherwise;
  if (!ended) return step;
  return [later, over, otherwise, unsure].includes(step) ? over : step + ' ' + over;
};
