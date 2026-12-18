import type { FlowListing } from '../conversation/api';
import type { Mode } from './retrievalEngine';

// Use only built-in copy and reviewed Capy metadata. Provider accounts,
// source IDs, sign-in links, values and user notes stay out of the list.
function connectorFlow(title: string, description: string, branch: string, names: readonly string[] = []) {
  const about = { title, description };
  const listing: FlowListing = {
    ...about,
    ...(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(branch) && !branch.includes('..') ? { branch } : {}),
    ...(names.length ? { names } : {}),
  };
  return { about, listing };
}

export const sourceFlow = (branch: string) => connectorFlow(
  'Connect Supabase',
  'Sign in and choose the Supabase project to read. You will review the Capy project and branch before saving a key.',
  branch,
);

export const approvalFlow = (branch: string, variable: string) => connectorFlow(
  'Approve the Supabase connector',
  'Check the source project and where the runner will save the existing publishable key.',
  branch, [variable],
);

export function retrievalFlowDetails(mode: Mode, label: string, branch: string, names: readonly string[], issue: boolean) {
  const action = mode === 'add' ? 'Add' : 'Replace';
  const title = issue ? 'Create a Resend sending key' : action + ' ' + label + ' settings';
  const fields = names.join(', ');
  const target = fields.length <= 450 ? fields : names.length + ' variables';
  const description = issue
    ? 'Review the verified domain before creating a sending-only key and saving ' + target + '.'
    : 'Confirm the ' + label + ' source before ' + (mode === 'add' ? 'adding ' : 'replacing ') + target + '.';
  return connectorFlow(title, description, branch, names);
}
