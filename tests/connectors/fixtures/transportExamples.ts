import type { Spec } from '../../../src/portable/definition';
import type { FlowPlan } from '../../../src/portable/flowContract';
import { testData } from '../../connectorTestData';

type Cases = Readonly<{
  studio: Spec;
  previewPlan: FlowPlan;
  profiles: readonly unknown[];
}>;
export const { studio, previewPlan, profiles: rawProfiles } = testData<Cases>('transport.json');
