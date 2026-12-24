import type { Mapping } from '../../../src/connectors/connectorManifest';
import type { Source } from '../../../src/portable/configuration';
import type { Spec } from '../../../src/portable/definition';
import { testData } from '../../connectorTestData';

type Sample = Readonly<{
  spec: Spec;
  source: Source;
  read: Mapping;
  mint: Mapping;
  approval: Readonly<{ scopes: readonly string[] }>;
}>;
export const recovery = testData<Sample>('recovery.json');
