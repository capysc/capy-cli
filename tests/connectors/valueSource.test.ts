import { expect, test } from 'bun:test';
import { AGENTS_BLOCK } from '../../src/core/agentsBlockPlan';
import { guide } from '../../src/commands/connectorFactoryCommand';

test('agent instructions classify individual values before connector discovery', () => {
  expect(AGENTS_BLOCK).toContain('offer in the final reply to verify that the app uses the new setting');
  for (const instructions of [AGENTS_BLOCK, guide.join('\n')]) {
    const decision = instructions.toLowerCase().indexOf('who supplies each value');
    const lookup = instructions.indexOf('capy connector list');
    expect(decision).toBeGreaterThanOrEqual(0);
    expect(lookup).toBeGreaterThan(decision);
    const direct = instructions.slice(decision, lookup);
    expect(direct).toContain('capy edit');
    expect(direct).toContain('without');
    expect(direct).toContain('Confirm the save and offer verification');
    expect(direct).toContain('provider sign-in');
    expect(direct).toContain('mixed request');
    expect(instructions.slice(lookup)).toContain('--from ID');
  }
});
