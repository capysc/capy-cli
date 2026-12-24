import type { Spec } from '../../../src/portable/definition';
import type { FlowPlan } from '../../../src/portable/flowContract';
import { testData } from '../../connectorTestData';

type Cases = Readonly<{
  printShop: Spec;
  studio: Spec;
  printPlan: FlowPlan;
  previewPlan: FlowPlan;
  profiles: readonly unknown[];
}>;
export const { printShop, studio, printPlan, previewPlan, profiles: rawProfiles } = testData<Cases>('transport.json');
