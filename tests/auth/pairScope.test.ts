import { describe, test, expect } from 'bun:test';
import { pairApprovalLink, resolvePairScope } from '../../src/auth/pairing/pairScope';
import { pairKeyFingerprint } from '../../src/crypto/pairFingerprint';
import { CapyError, ERROR_CODES } from '../../src/types/index';

const lock = (orgId: string, projectId: string) => () => ({ orgId, projectId }) as any;
const none = () => null;
const keys = () => true;
const noKeys = () => false;

describe('resolvePairScope: keep.lock and --org are hints, never required', () => {
  test('capy --remote with keys here only signs in, hinting the keep.lock org (CAP-1035)', () => {
    expect(resolvePairScope({ signIn: true }, '/x', { readProject: lock('org_1', 'proj_1'), hasKeys: keys }))
      .toEqual({ mode: 'session', orgId: 'org_1', projectId: null, signup: false });
    expect(resolvePairScope({ signIn: true }, '/x', { readProject: none, hasKeys: keys }))
      .toEqual({ mode: 'session', orgId: null, projectId: null, signup: false });
  });

  test('capy --remote with no keys here is a key handover, never a sign-in alone, in a project or not (CAP-1250)', () => {
    expect(resolvePairScope({ signIn: true }, '/x', { readProject: lock('org_1', 'proj_1'), hasKeys: noKeys }))
      .toEqual({ mode: 'transport', orgId: 'org_1', projectId: 'proj_1', signup: false });
    expect(resolvePairScope({ signIn: true }, '/x', { readProject: none, hasKeys: noKeys }))
      .toEqual({ mode: 'transport', orgId: null, projectId: null, signup: false });
  });

  test('a command that brings the keys itself only signs in, with or without keys here (CAP-1250)', () => {
    for (const hasKeys of [keys, noKeys]) {
      expect(resolvePairScope({ automatic: true, bringsKeys: true, org: 'org_1' }, '/x', { readProject: none, hasKeys }))
        .toEqual({ mode: 'session', orgId: 'org_1', projectId: null, signup: false });
    }
  });

  test('capy pair is always a key handover, keys here or not (CAP-1035): sign-in only is capy --remote', () => {
    for (const hasKeys of [keys, noKeys]) {
      expect(resolvePairScope({}, '/x', { readProject: lock('org_1', 'proj_1'), hasKeys }))
        .toEqual({ mode: 'transport', orgId: 'org_1', projectId: 'proj_1', signup: false });
    }
  });

  test('capy pair on a machine with no keys is an unhinted key handover outside a project', () => {
    expect(resolvePairScope({}, '/x', { readProject: none, hasKeys: noKeys }))
      .toEqual({ mode: 'transport', orgId: null, projectId: null, signup: false });
  });

  test('setup and automatic sign-in check the requested account and organization together', () => {
    for (const options of [{ setup: true }, { automatic: true }]) {
      const deps = { readProject: lock('org_1', 'proj_1'), hasKeys: (org: string | null, user?: string) => org === 'org_1' && user === 'user_1' };
      expect(resolvePairScope({ ...options, userId: 'user_1' }, '/x', deps).mode).toBe('session');
      expect(resolvePairScope({ ...options, userId: 'user_2' }, '/x', deps).mode).toBe('transport');
      expect(() => resolvePairScope({ ...options, userId: '../other' }, '/x', deps)).toThrow();
      expect(() => resolvePairScope({ ...options, org: '../other' }, '/x', deps)).toThrow();
    }
  });

  test('--org wins over keep.lock', () => {
    expect(resolvePairScope({ signIn: true, org: ' org_2 ' }, '/x', { readProject: lock('org_1', 'proj_1'), hasKeys: keys }).orgId).toBe('org_2');
  });

  test('capy pair with --org naming another org drops the project hint (it belongs to keep.lock\'s org)', () => {
    expect(resolvePairScope({ org: 'org_2' }, '/x', { readProject: lock('org_1', 'proj_1'), hasKeys: noKeys }))
      .toEqual({ mode: 'transport', orgId: 'org_2', projectId: null, signup: false });
  });

  test('--signup is an unhinted transport pairing, refused inside a project', () => {
    expect(resolvePairScope({ signup: true }, '/x', { readProject: none }))
      .toEqual({ mode: 'transport', orgId: null, projectId: null, signup: true });
    try {
      resolvePairScope({ signup: true }, '/x', { readProject: lock('org_1', 'proj_1') });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CapyError);
      expect((error as CapyError).code).toBe(ERROR_CODES.PAIR_SCOPE_REQUIRED);
    }
  });

  test('the approval link is Keep /pair for sign-in and /transport/pair for a key handover', () => {
    expect(pairApprovalLink({ mode: 'session', orgId: null, projectId: null, signup: false }, 'AB CD')).toMatch(/\/pair\?code=AB%20CD$/);
    expect(pairApprovalLink({ mode: 'transport', orgId: null, projectId: null, signup: false }, 'ABCD')).toMatch(/\/transport\/pair\?code=ABCD$/);
  });
});

describe('setup pairings (CAP-935, user flow Step 5): keep.lock decides', () => {
  test('capy setup in a folder with no keep.lock is a setup pairing, and its link says so', () => {
    const scope = resolvePairScope({ setup: true }, '/x', { readProject: none, hasKeys: noKeys });
    expect(scope).toEqual({ mode: 'transport', orgId: null, projectId: null, signup: false, setup: true });
    expect(pairApprovalLink(scope, 'ABCD')).toMatch(/\/transport\/pair\?code=ABCD&setup=1$/);
  });

  test('a sign-in-only setup pairing (keys here, no keep.lock) is still a setup pairing', () => {
    const scope = resolvePairScope({ setup: true }, '/x', { readProject: none, hasKeys: keys });
    expect(scope.setup).toBe(true);
    expect(pairApprovalLink(scope, 'ABCD')).toMatch(/\/pair\?code=ABCD&setup=1$/);
  });

  test('capy setup in a folder with keep.lock (keepless included) is not: sign-in or a key handover, no setup after the code', () => {
    for (const hasKeys of [keys, noKeys]) {
      const scope = resolvePairScope({ setup: true }, '/x', { readProject: lock('org_1', 'proj_1'), hasKeys });
      expect(scope.setup).toBeUndefined();
      expect(pairApprovalLink(scope, 'ABCD')).not.toContain('setup=');
    }
  });

  test('capy pair and every other pairing is never a setup pairing, even with no keep.lock', () => {
    for (const options of [{}, { signIn: true }, { signup: true }]) {
      const scope = resolvePairScope(options, '/x', { readProject: none, hasKeys: noKeys });
      expect(scope.setup).toBeUndefined();
      expect(pairApprovalLink(scope, 'ABCD')).not.toContain('setup=');
    }
  });
});

describe('pairKeyFingerprint', () => {
  test('matches the vector Keep and the service tests use', () => {
    const publicKey = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString('base64url');
    expect(pairKeyFingerprint(publicKey)).toBe('EE5C-8300-CD17-3089');
  });
});
