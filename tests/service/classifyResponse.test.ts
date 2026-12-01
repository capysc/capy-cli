import { describe, test, expect } from 'bun:test';
import { classifyResponse } from '../../src/service/serviceClient';
import { ERROR_CODES } from '../../src/types/index';

describe('classifyResponse', () => {
  test.each([
    ERROR_CODES.PROJECT_NOT_FOUND,
    ERROR_CODES.BRANCH_NOT_FOUND,
    ERROR_CODES.SNAPSHOT_NOT_FOUND,
    ERROR_CODES.NO_SECRETS,
  ])('accepts the service code %s', (code) => {
    expect(classifyResponse(code)).toBe(code);
  });

  test.each([undefined, null, true, 42, {}, [ERROR_CODES.NO_SECRETS], 'UNRECOGNISED_CODE'].map((code) => ({ code })))
    ('an undecodable value leaves the error generic: %p', ({ code }) => {
      expect(classifyResponse(code)).toBe(ERROR_CODES.SERVICE_ERROR);
    });

  test('a code with its own permission-denied contract cannot enter the generic decoder', () => {
    expect(classifyResponse(ERROR_CODES.MEMBERSHIP_REVOKED)).toBe(ERROR_CODES.SERVICE_ERROR);
  });
});
