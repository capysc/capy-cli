/**
 * One decision, made where the response is.
 *
 * `classifyResponse` replaces three separate re-derivations of the same fact,
 * each keyed on the service's prose:
 *
 *   - `errorScreen` picked its LAYOUT with `serverMsg.includes('Project not
 *     found')`, so rewording that sentence upstream would have dropped a user
 *     to the generic "Service error" panel and taken the recovery steps with it.
 *   - `getDecryptData` decided whether a 404 was fatal with
 *     `msg.includes('not found') && !msg.includes('No secrets')`.
 *   - `statusCommand` turned `err.message` into the `access_denied` badge that
 *     decides whether the report says `capy redeem` or `capy`.
 *
 * None of those would have failed a test when the wording changed. That is the
 * whole hazard: a string-keyed branch has no compile-time and no runtime signal
 * when its key moves. So this file pins the code the classifier returns, and
 * `noServerProseBranching` pins that nothing goes back to reading the sentence.
 * CAP-981: the 404 prose bridge is gone; only the server's `code` is read.
 */
import { describe, test, expect } from 'bun:test';
import { classifyResponse } from '../../src/service/serviceClient';
import { ERROR_CODES } from '../../src/types/index';

describe('classifyResponse — the server code wins', () => {
  test('a recognised `code` decides it, whatever the sentence says', () => {
    // The point of the whole change: prose becomes irrelevant once the server
    // sends a code. Here the message says one thing and the code says another.
    expect(
      classifyResponse({ code: 'PROJECT_NOT_FOUND', error: 'nope' }),
    ).toBe(ERROR_CODES.PROJECT_NOT_FOUND);
  });

  test('an UNRECOGNISED code is ignored rather than trusted', () => {
    // A server free to name any code could steer the CLI into a branch the CLI
    // never reasoned about. Unknown means SERVICE_ERROR, the safe default.
    expect(classifyResponse({ code: 'WHATEVER_I_LIKE' })).toBe(
      ERROR_CODES.SERVICE_ERROR,
    );
  });

  test('a non-string code cannot be smuggled through', () => {
    for (const code of [{}, true, 42, null, ['PROJECT_NOT_FOUND']]) {
      expect(classifyResponse({ code, error: 'Project not found' })).toBe(ERROR_CODES.SERVICE_ERROR);
    }
  });
});

describe('CAP-981: the message is never read', () => {
  test.each(['Snapshot not found', 'No secrets for this branch', 'Project not found', 'Branch "staging" not found'])('a 404 saying %p with no code is a service error', (message) => {
    expect(classifyResponse({ error: message })).toBe(ERROR_CODES.SERVICE_ERROR);
  });
});
