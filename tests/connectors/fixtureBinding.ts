import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ORG_ID, PROJECT_ID, BRANCH, type Harness } from '../helpers/pipedHarness';
import type { Review } from '../../src/connectors/privatePlan';

// The only valid destination is inside this disposable loopback harness.
// Even its simulated branch name is never used to infer isolation.
export const fixtureBinding = {
  owner:'user_test_piped', organization:ORG_ID, project:PROJECT_ID, branch:BRANCH,
} as const;

export function matchesSink(h: Harness, { plan }: Review) {
  const lock = JSON.parse(h.keepLockText());
  return plan.owner === fixtureBinding.owner && plan.organization === lock.org_id &&
    plan.project === lock.project_id && plan.branch === readFileSync(join(h.project,'.capy','branch'),'utf8') &&
    /^http:\/\/127\.0\.0\.1:[0-9]+$/.test(h.apiUrl);
}
