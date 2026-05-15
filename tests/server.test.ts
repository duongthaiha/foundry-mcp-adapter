/**
 * tests/server.test.ts
 *
 * Integration tests for the Express application exported from src/server.ts.
 *
 * Module interface (implemented by Tank):
 *   export function createServer(config: Config): express.Application
 *
 * These tests use supertest to drive the HTTP layer end-to-end in-process,
 * mocking only the OAuth token endpoint (fetch) and the downstream MCP server.
 *
 * Environment variables required by the server under test:
 *   MCP_API_KEY          — the expected inbound API key
 *   OAUTH_TOKEN_URL      — token endpoint (mocked)
 *   OAUTH_CLIENT_ID      — OAuth client ID
 *   OAUTH_CLIENT_SECRET  — OAuth client secret
 *   OAUTH_SCOPE          — OAuth scope
 *   DOWNSTREAM_MCP_URL   — downstream MCP server (mocked)
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createServer } from '../src/server.js';
import type { Config } from '../src/config.js';

// ---------------------------------------------------------------------------
// Test configuration — passed directly to createServer(); no env vars needed.
// ---------------------------------------------------------------------------

const TEST_API_KEY = 'integration-test-key-xyz';
const DOWNSTREAM_URL = 'https://d365-mcp.example.com/mcp';

const TEST_CONFIG: Config = {
  port: 3000,
  mcpApiKey: TEST_API_KEY,
  oauthTokenUrl: 'https://login.example.com/oauth2/token',
  oauthClientId: 'test-client-id',
  oauthClientSecret: 'test-client-secret',
  oauthScope: 'https://d365.example.com/.default',
  downstreamMcpUrl: DOWNSTREAM_URL,
  nodeEnv: 'test',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockSuccessfulTokenFetch() {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => ({
      access_token: 'mocked-bearer-token',
      token_type: 'Bearer',
      expires_in: 3600,
    }),
  });
}

function mockSuccessfulDownstreamMcp(body: unknown) {
  return Promise.resolve({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Express app integration', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    app = createServer(TEST_CONFIG);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    fetchMock.mockReset();
  });

  // -------------------------------------------------------------------------
  // FR-7: /health endpoint
  // -------------------------------------------------------------------------

  describe('GET /health', () => {
    it('returns 200 with a JSON body indicating healthy status', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/json/);
    });

    it('does not require an API key', async () => {
      // No x-api-key header — must still succeed
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
    });

    it('returns an object with a status or healthy field', async () => {
      const res = await request(app).get('/health');
      const body = res.body as Record<string, unknown>;
      const hasHealthIndicator =
        'status' in body || 'healthy' in body || 'ok' in body;
      expect(hasHealthIndicator).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // FR-2: /mcp — missing API key → 401
  // -------------------------------------------------------------------------

  describe('POST /mcp — missing API key', () => {
    it('returns 401 when x-api-key header is absent', async () => {
      const res = await request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
      expect(res.status).toBe(401);
    });

    it('does not call the downstream MCP when API key is missing', async () => {
      await request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
      // fetch should not have been called (no token request, no downstream call)
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // FR-2: /mcp — wrong API key → 401
  // -------------------------------------------------------------------------

  describe('POST /mcp — incorrect API key', () => {
    it('returns 401 when x-api-key header is wrong', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('x-api-key', 'totally-wrong-key')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
      expect(res.status).toBe(401);
    });

    it('does not call the downstream MCP when API key is wrong', async () => {
      fetchMock.mockReset();
      await request(app)
        .post('/mcp')
        .set('x-api-key', 'totally-wrong-key')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not leak the valid API key in the 401 response body', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('x-api-key', 'wrong-key')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
      const body = JSON.stringify(res.body);
      expect(body).not.toContain(TEST_API_KEY);
    });
  });

  // -------------------------------------------------------------------------
  // FR-4 / FR-5: /mcp — valid API key → forwarded with bearer token
  // -------------------------------------------------------------------------

  describe('POST /mcp — valid API key', () => {
    // Create a fresh app per test so the OAuthTokenManager cache is always cold
    // and positional fetch-mock ordering is reliable.
    let freshApp: any;
    beforeEach(() => {
      freshApp = createServer(TEST_CONFIG);
    });

    it('returns 200 and the downstream response body', async () => {
      fetchMock
        .mockResolvedValueOnce(mockSuccessfulTokenFetch())
        .mockResolvedValueOnce(
          mockSuccessfulDownstreamMcp({ jsonrpc: '2.0', result: { tools: [] }, id: 1 }),
        );

      const res = await request(freshApp)
        .post('/mcp')
        .set('x-api-key', TEST_API_KEY)
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(res.status).toBe(200);
    });

    it('acquires an OAuth token and attaches it as a Bearer header downstream', async () => {
      fetchMock
        .mockResolvedValueOnce(mockSuccessfulTokenFetch())
        .mockResolvedValueOnce(
          mockSuccessfulDownstreamMcp({ jsonrpc: '2.0', result: {}, id: 2 }),
        );

      await request(freshApp)
        .post('/mcp')
        .set('x-api-key', TEST_API_KEY)
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 2 });

      // Find the downstream call (the one to DOWNSTREAM_URL)
      const downstreamCall = fetchMock.mock.calls.find(
        ([url]) => typeof url === 'string' && url.startsWith(DOWNSTREAM_URL),
      );
      expect(downstreamCall).toBeDefined();
      const [, opts] = downstreamCall!;
      const authHeader: string =
        opts?.headers?.['Authorization'] ?? opts?.headers?.get?.('Authorization') ?? '';
      expect(authHeader).toMatch(/^Bearer /);
      // Ensure the token value is not the API key
      expect(authHeader).not.toContain(TEST_API_KEY);
    });

    it('does not expose OAuth client secret or API key in the MCP response body', async () => {
      fetchMock
        .mockResolvedValueOnce(mockSuccessfulTokenFetch())
        .mockResolvedValueOnce(
          mockSuccessfulDownstreamMcp({ jsonrpc: '2.0', result: { tools: ['getSales'] }, id: 3 }),
        );

      const res = await request(freshApp)
        .post('/mcp')
        .set('x-api-key', TEST_API_KEY)
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 3 });

      const body = JSON.stringify(res.body);
      expect(body).not.toContain(TEST_CONFIG.oauthClientSecret);
      expect(body).not.toContain(TEST_API_KEY);
    });
  });

  // -------------------------------------------------------------------------
  // NFR-4: Downstream failures surfaced explicitly
  // -------------------------------------------------------------------------

  describe('POST /mcp — downstream errors', () => {
    // Create a fresh app per test so the OAuthTokenManager cache is always cold.
    let freshApp: any;
    beforeEach(() => {
      freshApp = createServer(TEST_CONFIG);
    });

    it('does not return 200 when downstream MCP returns 502', async () => {
      fetchMock
        .mockResolvedValueOnce(mockSuccessfulTokenFetch())
        .mockResolvedValueOnce(
          Promise.resolve({
            ok: false,
            status: 502,
            headers: new Headers({ 'content-type': 'text/plain' }),
            text: async () => 'Bad Gateway',
          }),
        );

      const res = await request(freshApp)
        .post('/mcp')
        .set('x-api-key', TEST_API_KEY)
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 4 });

      expect(res.status).not.toBe(200);
    });

    it('does not return 200 when downstream MCP is unreachable', async () => {
      fetchMock
        .mockResolvedValueOnce(mockSuccessfulTokenFetch())
        .mockRejectedValueOnce(new TypeError('fetch failed: ECONNREFUSED'));

      const res = await request(freshApp)
        .post('/mcp')
        .set('x-api-key', TEST_API_KEY)
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 5 });

      expect(res.status).not.toBe(200);
    });

    it('does not return 200 when the OAuth token fetch fails', async () => {
      fetchMock.mockRejectedValueOnce(new Error('token endpoint down'));

      const res = await request(freshApp)
        .post('/mcp')
        .set('x-api-key', TEST_API_KEY)
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 6 });

      expect(res.status).not.toBe(200);
    });
  });
});
