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

export const approvalFlow = (branch: string, variable: string) => connectorFlow(
  'Approve the connector',
  'Check the source and where the runner will save the selected variable.',
  branch, [variable],
);

export function retrievalFlowDetails(mode: Mode, label: string, branch: string, names: readonly string[]) {
  const title = (mode === 'add' ? 'Add' : 'Replace') + ' ' + label + (names.length === 1 ? ' variable' : ' variables');
  const fields = names.join(', ');
  const target = fields.length <= 450 ? fields : names.length + ' variables';
  const description = 'Confirm the ' + label + ' source before ' + (mode === 'add' ? 'adding ' : 'replacing ') + target + '.';
  return connectorFlow(title, description, branch, names);
}
