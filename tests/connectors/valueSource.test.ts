import { expect, test } from 'bun:test';
import { guide } from '../../src/commands/connectorFactoryCommand';

test('the connector guide classifies individual values before connector discovery', () => {
  for (const instructions of [guide.join('\n')]) {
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
    expect(instructions).not.toContain('capy connector configure');
    for (const action of ['add', 'edit']) {
      expect(instructions).toContain('capy ' + action + ' NAME --from ID --definition-version N --hash SHA256 --map FIELD=NAME --plan FILE');
    }
  }
});
