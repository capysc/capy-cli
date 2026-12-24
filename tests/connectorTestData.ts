// Test data is deliberately separate from all installed files. Read only JSON.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.env.CAPY_TEST_DATA ?? resolve(__dirname, '../../capy-connectors/testdata');
export const examplesRoot = join(root, 'cli', 'examples');
export const testData = <T>(name: string): T => JSON.parse(readFileSync(join(root, 'cli', name), 'utf8'));
