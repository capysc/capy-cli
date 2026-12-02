import { jest, describe, test, expect, beforeEach } from 'bun:test';
import { classifyResponse, ServiceClient, rateInfoOf } from '../../src/service/serviceClient';
import { TransportStatus, TransportWireState } from '../../src/service/transportStatus';
import { ServiceToken, CapyError, ERROR_CODES } from '../../src/types/index';

// Mock global fetch
const mockFetch = jest.fn();
global.fetch = mockFetch as any;

function mockFetchResponse(data: any, ok = true, status = 200) {
  return {
    ok,
    status,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  } as unknown as Response;
}

describe('ServiceClient', () => {
  const defaultServiceUrl = 'http://localhost:3002';
  const makeClient = (): ServiceClient => new ServiceClient(defaultServiceUrl);

  beforeEach(() => jest.clearAllMocks());

  describe('setTokenProvider', () => {
    test('should configure authorization header via provider callback', () => {
      const serviceClient = makeClient();
      const token: ServiceToken = {
        access_token: 'test_token',
        expires_at: Date.now() + 3600000,
        organization_id: 'org_123',
        user_id: 'user_456'
      };

      serviceClient.setTokenProvider(async () => token);

      // Verify that subsequent requests include auth header
      // This is tested implicitly in other test methods
    });
  });

  describe('getDecryptData', () => {
    test('should retrieve decrypt data successfully', async () => {
      const serviceClient = makeClient();
      const projectId = 'proj_123';
      const mockData = {
        env_file: 'API_KEY=test123\nDB_URL=postgres://localhost',
        permissions: ['*']
      };

      mockFetch.mockResolvedValue(mockFetchResponse(mockData));

      const result = await serviceClient.getDecryptData(projectId);

      expect(mockFetch).toHaveBeenCalledWith(
        `${defaultServiceUrl}/secrets/${projectId}`,
        expect.objectContaining({ method: 'GET' })
      );
      expect(result.env_content).toBe(mockData.env_file);
    });

    test('should include authorization header when token is set', async () => {
      const serviceClient = makeClient();
      const token: ServiceToken = {
        access_token: 'test_token',
        expires_at: Date.now() + 3600000,
        organization_id: 'org_123',
        user_id: 'user_456'
      };
      serviceClient.setTokenProvider(async () => token);

      mockFetch.mockResolvedValue(mockFetchResponse({ env_file: '', permissions: [] }));

      await serviceClient.getDecryptData('proj_123');

      expect(mockFetch).toHaveBeenCalledWith(
        `${defaultServiceUrl}/secrets/proj_123`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test_token',
          }),
        })
      );
    });

    test.each(['No secrets have been pushed.', 'Project not found', 'The wording was changed.'])(
      'returns empty data only on the NO_SECRETS contract, even when the error says %p', async (message) => {
        const serviceClient = makeClient();
        mockFetch.mockResolvedValue(mockFetchResponse(
          { error: message, code: ERROR_CODES.NO_SECRETS }, false, 404,
        ));

        const result = await serviceClient.getDecryptData('new_proj');
        expect(result.env_content).toHaveLength(0);
      },
    );

    test.each([
      [undefined, ERROR_CODES.SERVICE_ERROR],
      ['UNRECOGNISED_CODE', ERROR_CODES.SERVICE_ERROR],
      [ERROR_CODES.PROJECT_NOT_FOUND, ERROR_CODES.PROJECT_NOT_FOUND],
      [ERROR_CODES.SNAPSHOT_NOT_FOUND, ERROR_CODES.SNAPSHOT_NOT_FOUND],
    ] as const)(
      'a 404 with code %p never opens an empty project', async (code, expected) => {
        const serviceClient = makeClient();
        mockFetch.mockResolvedValue(mockFetchResponse(
          { error: 'No secrets have been pushed to this project yet.', code }, false, 404,
        ));

        await expect(serviceClient.getDecryptData('new_proj')).rejects.toMatchObject({
          code: expected,
        });
      },
    );

    test('should throw on non-404 service errors', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse(
        { error: 'Internal server error' }, false, 500
      ));

      await expect(serviceClient.getDecryptData('invalid_proj')).rejects.toThrow(CapyError);
    });

    test('should handle network errors', async () => {
      const serviceClient = makeClient();
      const networkError = Object.assign(new Error('Network Error'), { code: 'ECONNREFUSED' });
      mockFetch.mockRejectedValue(networkError);

      await expect(serviceClient.getDecryptData('proj_123')).rejects.toThrow(CapyError);
      await expect(serviceClient.getDecryptData('proj_123')).rejects.toThrow(/Failed to connect to .*Capy.*service/);
    });
  });

  describe('initializeProject', () => {
    test('should create new project successfully', async () => {
      const serviceClient = makeClient();
      const projectName = 'test-project';
      const organizationId = 'org_123';
      const mockData = {
        id: 'proj_456',
        name: projectName,
        organization_id: organizationId,
        s3_prefix: `${organizationId}/proj_456`
      };

      mockFetch.mockResolvedValue(mockFetchResponse(mockData));

      const result = await serviceClient.initializeProject(projectName, organizationId);

      expect(mockFetch).toHaveBeenCalledWith(
        `${defaultServiceUrl}/projects`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: projectName, organization_id: organizationId }),
        })
      );
      expect(result.project_id).toBe('proj_456');
      expect(result.project_name).toBe(projectName);
      expect(result.org_id).toBe(organizationId);
      expect(result.created).toBe(true);
    });

    test('should include auth headers when authenticated', async () => {
      const serviceClient = makeClient();
      const token: ServiceToken = {
        access_token: 'test_token',
        expires_at: Date.now() + 3600000,
        organization_id: 'org_123',
        user_id: 'user_456'
      };
      serviceClient.setTokenProvider(async () => token);

      mockFetch.mockResolvedValue(mockFetchResponse({
        id: 'proj_456', name: 'test', organization_id: 'org_123', s3_prefix: 'org_123/proj_456'
      }));

      await serviceClient.initializeProject('test', 'org_123');

      expect(mockFetch).toHaveBeenCalledWith(
        `${defaultServiceUrl}/projects`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test_token',
          }),
        })
      );
    });

    test('should handle project creation errors', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse(
        { error: 'Project name already exists' }, false, 400
      ));

      await expect(serviceClient.initializeProject('existing', 'org_123')).rejects.toThrow(CapyError);
    });
  });

  describe('pushVariables', () => {
    test('should push variables successfully', async () => {
      const serviceClient = makeClient();
      const projectId = 'proj_123';
      const variables = { API_KEY: 'test123', DB_URL: 'postgres://localhost' };

      mockFetch.mockResolvedValue(mockFetchResponse({ success: true }));

      const result = await serviceClient.pushVariables(projectId, variables, null, undefined, 'test-encryption-key');

      expect(mockFetch).toHaveBeenCalledWith(
        `${defaultServiceUrl}/secrets/${projectId}`,
        expect.objectContaining({
          method: 'POST',
        })
      );

      // Verify the body contains encrypted values (capy: prefix)
      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse((callArgs[1] as any).body);
      expect(body.env_file).toContain('API_KEY=capy:');
      expect(body.env_file).toContain('DB_URL=capy:');
      expect(body.keep_file).toBeDefined();

      expect(result.success).toBe(true);
      // Non-mock push returns resource IDs
      expect(result.variables).toHaveProperty('API_KEY');
      expect(result.variables).toHaveProperty('DB_URL');
      expect(result.variables.API_KEY.resource_id).toBeDefined();
    });

    test('should handle push errors', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse(
        { error: 'Insufficient permissions' }, false, 403
      ));

      await expect(serviceClient.pushVariables('proj_123', {}, null, undefined, 'test-encryption-key')).rejects.toThrow(CapyError);
      await expect(serviceClient.pushVariables('proj_123', {}, null, undefined, 'test-encryption-key')).rejects.toThrow('Insufficient permissions');
    });
  });

  describe('custom service URL', () => {
    test('should use custom service URL', async () => {
      const customUrl = 'https://api.example.com';
      const customClient = new ServiceClient(customUrl);

      mockFetch.mockResolvedValue(mockFetchResponse({ env_file: '', permissions: [] }));

      await customClient.getDecryptData('proj_123');

      expect(mockFetch).toHaveBeenCalledWith(
        `${customUrl}/secrets/proj_123`,
        expect.anything()
      );
    });
  });

  describe('403 response code threading', () => {
    // The CLI's destructive cleanup paths (cleanupOrgData, etc.) gate on
    // err.details.code === 'MEMBERSHIP_REVOKED' to avoid wiping local key
    // material on ambiguous 403s. The serviceClient is responsible for
    // surfacing the server's `code` field — these tests pin that behavior.

    test('threads MEMBERSHIP_REVOKED code into err.details when present', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse(
        { error: 'You are no longer a member of this organization', code: 'MEMBERSHIP_REVOKED' },
        false,
        403,
      ));

      try {
        await serviceClient.getDecryptData('proj_kicked');
        throw new Error('expected request to throw');
      } catch (err: any) {
        expect(err).toBeInstanceOf(CapyError);
        expect(err.code).toBe(ERROR_CODES.PERMISSION_DENIED);
        expect(err.details?.status).toBe(403);
        expect(err.details?.code).toBe('MEMBERSHIP_REVOKED');
      }
    });

    test('leaves err.details.code undefined when the server omits code', async () => {
      const serviceClient = makeClient();
      // Bare 403 (e.g., route-handler token-scope mismatch). Cleanup must
      // NOT fire — verified by the absence of any `code` on the error.
      mockFetch.mockResolvedValue(mockFetchResponse(
        { error: 'Not authorized for this organization' },
        false,
        403,
      ));

      try {
        await serviceClient.getDecryptData('proj_wrongorg');
        throw new Error('expected request to throw');
      } catch (err: any) {
        expect(err).toBeInstanceOf(CapyError);
        expect(err.code).toBe(ERROR_CODES.PERMISSION_DENIED);
        expect(err.details?.status).toBe(403);
        expect(err.details?.code).toBeUndefined();
      }
    });

    test('ignores non-string code fields on 403 to avoid spoofed wipes', async () => {
      const serviceClient = makeClient();
      // Defense in depth: if the server (or a man-in-the-middle on a
      // localhost-vs-prod misconfig) returns code: true / 1 / object, we
      // must not coerce it into the kick gate.
      mockFetch.mockResolvedValue(mockFetchResponse(
        { error: 'forbidden', code: 12345 },
        false,
        403,
      ));

      try {
        await serviceClient.getDecryptData('proj_x');
        throw new Error('expected request to throw');
      } catch (err: any) {
        expect(err.details?.code).toBeUndefined();
      }
    });
  });

  // The poll understands the explicit durable state and the legacy pickup contract.
  describe('getTransportStatus', () => {
    test('200 {state: "pending", expires_at} -> pending', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ state: TransportWireState.Pending, expires_at: '2026-10-01T00:15:00.000Z' }));
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Pending, expiresAt: '2026-10-01T00:15:00.000Z' });
    });

    test('an activated state confirms redemption', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ state: TransportWireState.Activated }));
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Redeemed });
    });

    test('a coded 404 still closes the poll after legacy one-time pickup', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ error: 'The wording can change.', code: ERROR_CODES.TRANSPORT_NOT_FOUND }, false, 404));
      expect(await serviceClient.getTransportStatus('transport-1')).toEqual({ kind: TransportStatus.Redeemed });
    });

    test('404 WITHOUT the TRANSPORT_NOT_FOUND code -> unknown, never redeemed', async () => {
      const serviceClient = makeClient();
      // e.g. an older service with no /transports/:id route yet, returning
      // a bare 404 with no body or an unrelated one.
      mockFetch.mockResolvedValue(mockFetchResponse({}, false, 404));
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Unknown });
    });

    test('410 with code TRANSPORT_EXPIRED -> expired', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ error: 'expired', code: ERROR_CODES.TRANSPORT_EXPIRED }, false, 410));
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Expired });
    });

    test('400 INVALID_FORMAT (bad id) -> unknown', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ error: 'bad id', code: ERROR_CODES.INVALID_FORMAT }, false, 400));
      const result = await serviceClient.getTransportStatus('not-an-id');
      expect(result).toEqual({ kind: TransportStatus.Unknown });
    });

    test('429 (mutation limiter) -> unknown, same as any other non-decisive answer', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ error: 'rate limited' }, false, 429));
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Unknown });
    });

    test('401 -> unknown (never treated as redeemed/expired)', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ error: 'unauthorized' }, false, 401));
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Unknown });
    });

    test('5xx -> unknown', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ error: 'boom' }, false, 500));
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Unknown });
    });

    test.each([ERROR_CODES.TRANSPORT_NOT_FOUND, ERROR_CODES.TRANSPORT_EXPIRED])(
      'a 500 with %s does not imply redemption or expiration', async (code) => {
        const serviceClient = makeClient();
        mockFetch.mockResolvedValue(mockFetchResponse({ code }, false, 500));
        expect(await serviceClient.getTransportStatus('transport-1')).toEqual({ kind: TransportStatus.Unknown });
      },
    );

    test('a pending response without an expiration timestamp is unknown', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ state: TransportWireState.Pending }));
      expect(await serviceClient.getTransportStatus('transport-1')).toEqual({ kind: TransportStatus.Unknown });
    });

    test('a network error -> unknown', async () => {
      const serviceClient = makeClient();
      const networkError = Object.assign(new Error('Network Error'), { code: 'ECONNREFUSED' });
      mockFetch.mockRejectedValue(networkError);
      const result = await serviceClient.getTransportStatus('transport-1');
      expect(result).toEqual({ kind: TransportStatus.Unknown });
    });

    test('requests GET /transports/:id with the id URL-encoded', async () => {
      const serviceClient = makeClient();
      mockFetch.mockResolvedValue(mockFetchResponse({ state: TransportWireState.Pending, expires_at: 'x' }));
      await serviceClient.getTransportStatus('abc/def');
      expect(mockFetch).toHaveBeenCalledWith(
        `${defaultServiceUrl}/transports/${encodeURIComponent('abc/def')}`,
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

});

describe('ServiceClient.getOrgRepos (REPO_LINKS_UNSUPPORTED)', () => {
  const client = () => new ServiceClient('http://localhost:3002');

  test('a 404 (the service predates the route) is REPO_LINKS_UNSUPPORTED, decided by the status and whatever the body says', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ error: 'Project not found' }, false, 404));
    const err = await client().getOrgRepos('org1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CapyError);
    expect((err as CapyError).code).toBe(ERROR_CODES.REPO_LINKS_UNSUPPORTED);
    expect((err as CapyError).details?.status).toBe(404);
  });

  test('a 404 the server attributes to the org stays ORG_NOT_FOUND', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ error: 'x', code: 'ORG_NOT_FOUND' }, false, 404));
    const err = await client().getOrgRepos('org1').catch((e: unknown) => e);
    expect((err as CapyError).code).toBe(ERROR_CODES.ORG_NOT_FOUND);
  });

  test('a 403 stays PERMISSION_DENIED and a 500 stays SERVICE_ERROR', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ error: 'no', code: 'PERMISSION_DENIED' }, false, 403));
    expect(((await client().getOrgRepos('org1').catch((e: unknown) => e)) as CapyError).code).toBe(ERROR_CODES.PERMISSION_DENIED);
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ error: 'boom' }, false, 500));
    expect(((await client().getOrgRepos('org1').catch((e: unknown) => e)) as CapyError).code).toBe(ERROR_CODES.SERVICE_ERROR);
  });

  test('a 200 returns the links untouched', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ org_id: 'org1', repos: [] }));
    expect(await client().getOrgRepos('org1')).toEqual({ org_id: 'org1', repos: [] });
  });
});

// ── Rate-limit headers (CAP-698) ────────────────────────────────────────────

describe('rate-limit headers as structured fields', () => {
  const withHeaders = (data: unknown, headers: Record<string, string>, ok = true, status = 200): Response =>
    ({ ...(mockFetchResponse(data, ok, status) as object), headers: new Headers(headers) }) as unknown as Response;
  const client = () => new ServiceClient('http://localhost:3002');

  test('rateInfoOf reads RateLimit-Remaining and RateLimit-Reset (seconds) into remaining and an absolute resetAt', () => {
    expect(rateInfoOf(withHeaders({}, { 'RateLimit-Remaining': '7', 'RateLimit-Reset': '12' }), 1000)).toEqual({ remaining: 7, resetAt: 13_000 });
  });

  test('either header missing or not a number: no reading', () => {
    expect(rateInfoOf(withHeaders({}, { 'RateLimit-Remaining': '7' }), 1000)).toBeUndefined();
    expect(rateInfoOf(withHeaders({}, { 'RateLimit-Remaining': 'lots', 'RateLimit-Reset': '12' }), 1000)).toBeUndefined();
    expect(rateInfoOf(mockFetchResponse({}), 1000)).toBeUndefined(); // a response with no headers object at all
  });

  test('getDecryptData and pushSecrets hand the reading to the optional callback; callers that pass none are unaffected', async () => {
    const seen = jest.fn();
    mockFetch.mockResolvedValueOnce(withHeaders({ env_file: '', permissions: [] }, { 'RateLimit-Remaining': '41', 'RateLimit-Reset': '30' }));
    await client().getDecryptData('p1', 'main', undefined, true, seen);
    mockFetch.mockResolvedValueOnce(withHeaders({ keep_hash: 'h' }, { 'RateLimit-Remaining': '40', 'RateLimit-Reset': '29' }));
    await client().pushSecrets('p1', '{}', 'blob', 'main', seen);
    expect(seen.mock.calls.map((c) => (c[0] as { remaining: number }).remaining)).toEqual([41, 40]);
    mockFetch.mockResolvedValueOnce(withHeaders({ keep_hash: 'h' }, { 'RateLimit-Remaining': '1', 'RateLimit-Reset': '1' }));
    expect(await client().pushSecrets('p1', '{}', 'blob', 'main')).toEqual({ keep_hash: 'h' });
  });

  test('a 429 is RATE_LIMITED with the wait it asked for in structured details (Retry-After first, else RateLimit-Reset)', async () => {
    mockFetch.mockResolvedValueOnce(withHeaders({ error: 'x' }, { 'Retry-After': '3', 'RateLimit-Reset': '9' }, false, 429));
    const a = (await client().pushSecrets('p1', '{}', 'b', 'main').catch((e: unknown) => e)) as CapyError;
    expect(a.code).toBe(ERROR_CODES.RATE_LIMITED);
    expect(a.details).toMatchObject({ status: 429, retry_after_ms: 3000 });
    mockFetch.mockResolvedValueOnce(withHeaders({ error: 'x' }, { 'RateLimit-Remaining': '0', 'RateLimit-Reset': '9' }, false, 429));
    const b = (await client().pushSecrets('p1', '{}', 'b', 'main').catch((e: unknown) => e)) as CapyError;
    expect(b.details).toMatchObject({ retry_after_ms: 9000 });
  });
});

// ── pushSecrets: the base it was built from, and the server's 409 (CAP-712) ─

describe('pushSecrets base_keep_hash and SECRETS_STALE_BASE', () => {
  const client = () => new ServiceClient('http://localhost:3002');
  const sentBody = (): Record<string, unknown> => JSON.parse(String(mockFetch.mock.calls[0][1].body));
  beforeEach(() => jest.clearAllMocks());

  test('the base hash rides in the body when given, and is absent when not (an older server just ignores it)', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ keep_hash: 'h' }));
    await client().pushSecrets('p1', '{}', 'blob', 'main', undefined, 'a'.repeat(64));
    expect(sentBody()).toEqual({ keep_file: '{}', env_blob: 'blob', branch: 'main', base_keep_hash: 'a'.repeat(64) });

    jest.clearAllMocks();
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ keep_hash: 'h' }));
    await client().pushSecrets('p1', '{}', 'blob', 'main');
    expect(sentBody()).toEqual({ keep_file: '{}', env_blob: 'blob', branch: 'main' });
  });

  test('CAP-976: deploy_config rides verbatim when given (null included), and is absent otherwise', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ keep_hash: 'h' }));
    await client().pushSecrets('p1', '{}', 'blob', 'main', undefined, undefined, '{"version":"1","targets":{}}\n');
    expect(sentBody()).toEqual({ keep_file: '{}', env_blob: 'blob', branch: 'main', deploy_config: '{"version":"1","targets":{}}\n' });
    jest.clearAllMocks();
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ keep_hash: 'h' }));
    await client().pushSecrets('p1', '{}', 'blob', 'main', undefined, undefined, null);
    expect(sentBody()).toEqual({ keep_file: '{}', env_blob: 'blob', branch: 'main', deploy_config: null });
  });

  test('a 409 with code SECRETS_STALE_BASE is thrown with that code, decided by the code and not the sentence', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ code: 'SECRETS_STALE_BASE', latest_keep_hash: 'b'.repeat(64), error: 'any wording at all' }, false, 409));
    const err = (await client().pushSecrets('p1', '{}', 'blob', 'main', undefined, 'a'.repeat(64)).catch((e: unknown) => e)) as CapyError;
    expect(err).toBeInstanceOf(CapyError);
    expect(err.code).toBe(ERROR_CODES.SECRETS_STALE_BASE);
    expect(err.details).toMatchObject({ status: 409, data: { latest_keep_hash: 'b'.repeat(64) } });
  });

  test('a 409 carrying some other code is not mistaken for it', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ code: 'SOMETHING_ELSE', error: 'SECRETS_STALE_BASE' }, false, 409));
    const err = (await client().pushSecrets('p1', '{}', 'blob', 'main').catch((e: unknown) => e)) as CapyError;
    expect(err.code).toBe(ERROR_CODES.SERVICE_ERROR);
  });
});

describe('ServiceClient.getSecretIndex', () => {
  const client = () => new ServiceClient('http://localhost:3002');
  const urlOfLastCall = (): string => String(mockFetch.mock.calls[mockFetch.mock.calls.length - 1][0]);

  test('without options it sends exactly the request it always did: no query', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ org_id: 'org1', rows: [], skipped: [] }));
    await client().getSecretIndex('org1');
    expect(urlOfLastCall()).toBe('http://localhost:3002/orgs/org1/secrets');
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ org_id: 'org1', rows: [], skipped: [] }));
    await client().getSecretIndex('org1', {});
    expect(urlOfLastCall()).toBe('http://localhost:3002/orgs/org1/secrets');
  });

  test('with a project it sends that project id, encoded, as project_id', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ org_id: 'org1', rows: [], skipped: [] }));
    await client().getSecretIndex('org1', { projectId: 'p/1 &x' });
    expect(urlOfLastCall()).toBe('http://localhost:3002/orgs/org1/secrets?project_id=p%2F1%20%26x');
  });
});

describe('ServiceClient deploy tokens: credential generation', () => {
  const client = () => new ServiceClient('http://localhost:3002');
  const lastCall = () => mockFetch.mock.calls[mockFetch.mock.calls.length - 1];

  test('createDeployToken sends credential_generation in the POST body', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ outer_blob: 'ob' }));
    const r = await client().createDeployToken('org1', 'dep1', 'proj1', 'inner', 'deploy_key');
    expect(r).toEqual({ outer_blob: 'ob' });
    expect(lastCall()[0]).toBe('http://localhost:3002/orgs/org1/deploy');
    expect((lastCall()[1] as any).method).toBe('POST');
    expect(JSON.parse((lastCall()[1] as any).body)).toEqual({
      deploy_id: 'dep1',
      project_id: 'proj1',
      inner_blob: 'inner',
      credential_generation: 'deploy_key',
    });
  });

  test('instructions: the query is sent for a deploy_key mint and omitted entirely otherwise', async () => {
    mockFetch.mockResolvedValueOnce(mockFetchResponse({ platform: 'vercel', markdown: 'md' }));
    await client().fetchDeployInstructions('vercel', 'deploy_key');
    expect(lastCall()[0]).toBe('http://localhost:3002/deploy/instructions/vercel?credential_generation=deploy_key');

    mockFetch.mockResolvedValueOnce(mockFetchResponse({ platform: 'vercel', markdown: 'md' }));
    await client().fetchDeployInstructions('vercel');
    expect(lastCall()[0]).toBe('http://localhost:3002/deploy/instructions/vercel');
  });

  test('instructions: when the service cannot be reached the fallback names the variables of the requested generation', async () => {
    mockFetch.mockRejectedValueOnce(new Error('offline'));
    const scoped = await client().fetchDeployInstructions('vercel', 'deploy_key');
    expect(scoped.markdown).toContain('_SECRETS_BLOB');
    expect(scoped.markdown).toContain('_DEPLOY_KEY');

    mockFetch.mockResolvedValueOnce(mockFetchResponse({ error: 'x' }, false, 500));
    const legacy = await client().fetchDeployInstructions('vercel');
    expect(legacy.markdown).toContain('SECRETS_BLOB and PROJECT_KEY');
    expect(legacy.markdown).not.toContain('_DEPLOY_KEY');
  });

  test('the new error code is in the registry, so a service answer carrying it is recognised', () => {
    expect(ERROR_CODES.INVALID_CREDENTIAL_GENERATION).toBe('INVALID_CREDENTIAL_GENERATION');
    expect(classifyResponse('INVALID_CREDENTIAL_GENERATION')).toBe(
      ERROR_CODES.INVALID_CREDENTIAL_GENERATION,
    );
  });
});
