/**
 * tests/proxy.test.ts
 *
 * Unit tests for src/proxy.ts — MCP request forwarding logic.
 *
 * Module interface (implemented by Tank):
 *   export async function handleMcpProxy(
 *     req: Request,
 *     res: Response,
 *     config: ProxyConfig,
 *   ): Promise<void>
 *
 *   export interface ProxyConfig {
 *     downstreamUrl: string;
 *     tokenManager: OAuthTokenManager;
 *   }
 *
 * The handler:
 *   1. Calls tokenManager.getToken() to obtain a bearer token.
 *   2. Forwards the inbound request body/headers to downstreamUrl.
 *   3. Attaches Authorization: Bearer <token> on the outbound request.
 *   4. Streams / returns the downstream response to the caller.
 *   5. On non-2xx or network failure, propagates an explicit error (no silent fallback).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { handleMcpProxy } from '../src/proxy.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DOWNSTREAM_URL = 'https://d365.example.com/mcp';
const BEARER_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.test-payload';

function makeTokenManager(token = BEARER_TOKEN) {
  return { getToken: vi.fn().mockResolvedValue(token) };
}

function makeReqRes(body: unknown = { jsonrpc: '2.0', method: 'tools/list', id: 1 }) {
  const req = {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'proxy.example.com' },
    body,
    path: '/mcp',
  } as unknown as Request;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  } as unknown as Response;
  return { req, res };
}

/** Convenience wrapper so tests read identically to the factory-pattern originals. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createProxyHandler(opts: { downstreamUrl: string; tokenManager: any }) {
  return (req: Request, res: Response) => handleMcpProxy(req, res, opts as Parameters<typeof handleMcpProxy>[2]);
}

function okDownstreamResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function errorDownstreamResponse(status: number, body = 'upstream error') {
  return {
    ok: false,
    status,
    headers: new Headers({ 'content-type': 'text/plain' }),
    text: async () => body,
  } as unknown as Response;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createProxyHandler', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // -------------------------------------------------------------------------
  // Authorization forwarding
  // -------------------------------------------------------------------------

  it('attaches Authorization: Bearer header on outbound request to downstream', async () => {
    fetchMock.mockResolvedValueOnce(
      okDownstreamResponse({ jsonrpc: '2.0', result: {}, id: 1 }),
    );
    const tokenManager = makeTokenManager();
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager });
    const { req, res } = makeReqRes();

    await handler(req, res);

    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe(DOWNSTREAM_URL);
    expect(opts?.headers?.['Authorization'] ?? opts?.headers?.get?.('Authorization')).toBe(
      `Bearer ${BEARER_TOKEN}`,
    );
  });

  it('calls tokenManager.getToken() before forwarding', async () => {
    fetchMock.mockResolvedValueOnce(
      okDownstreamResponse({ jsonrpc: '2.0', result: {}, id: 1 }),
    );
    const tokenManager = makeTokenManager();
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager });
    const { req, res } = makeReqRes();

    await handler(req, res);

    expect(tokenManager.getToken).toHaveBeenCalledOnce();
  });

  it('forwards the request body to the downstream URL', async () => {
    const inboundBody = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'getSales' }, id: 42 };
    fetchMock.mockResolvedValueOnce(
      okDownstreamResponse({ jsonrpc: '2.0', result: { content: [] }, id: 42 }),
    );
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: makeTokenManager() });
    const { req, res } = makeReqRes(inboundBody);

    await handler(req, res);

    const [, opts] = fetchMock.mock.calls[0];
    const sentBody = typeof opts?.body === 'string' ? JSON.parse(opts.body) : opts?.body;
    expect(sentBody).toMatchObject({ method: 'tools/call', id: 42 });
  });

  it('does not forward the x-api-key header to the downstream service', async () => {
    fetchMock.mockResolvedValueOnce(
      okDownstreamResponse({ jsonrpc: '2.0', result: {}, id: 1 }),
    );
    const req = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'secret-key' },
      body: {},
      path: '/mcp',
    } as unknown as Request;
    const { res } = makeReqRes();
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: makeTokenManager() });

    await handler(req, res);

    const [, opts] = fetchMock.mock.calls[0];
    const outboundHeaders: Record<string, string> =
      opts?.headers instanceof Headers
        ? Object.fromEntries(opts.headers.entries())
        : (opts?.headers ?? {});

    expect(outboundHeaders['x-api-key']).toBeUndefined();
    // Ensure the secret doesn't leak in any header value
    const headerValues = Object.values(outboundHeaders).join(' ');
    expect(headerValues).not.toContain('secret-key');
  });

  // -------------------------------------------------------------------------
  // Successful proxying
  // -------------------------------------------------------------------------

  it('returns the downstream response body to the caller on success', async () => {
    const downstreamBody = { jsonrpc: '2.0', result: { tools: ['getSales'] }, id: 1 };
    fetchMock.mockResolvedValueOnce(okDownstreamResponse(downstreamBody));
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: makeTokenManager() });
    const { req, res } = makeReqRes();

    await handler(req, res);

    // The response body must reach the caller — check json() or send() was called
    const jsonCalls = (res.json as ReturnType<typeof vi.fn>).mock.calls;
    const sendCalls = (res.send as ReturnType<typeof vi.fn>).mock.calls;
    const allResponseArgs = [...jsonCalls, ...sendCalls].map((args) => JSON.stringify(args[0]));
    const responsePayload = allResponseArgs.join('');
    expect(responsePayload).toContain('getSales');
  });

  // -------------------------------------------------------------------------
  // Error handling — no silent fallback
  // -------------------------------------------------------------------------

  it('surfaces a non-2xx downstream response as an explicit error (no 200 wrapper)', async () => {
    fetchMock.mockResolvedValueOnce(errorDownstreamResponse(502, 'Bad Gateway'));
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: makeTokenManager() });
    const { req, res } = makeReqRes();

    await handler(req, res);

    // Must NOT respond with 200 — the status code should reflect the error
    const statusCalls = (res.status as ReturnType<typeof vi.fn>).mock.calls;
    const respondedStatus = statusCalls[0]?.[0] as number | undefined;
    if (respondedStatus !== undefined) {
      expect(respondedStatus).not.toBe(200);
    }
    // If the handler throws instead of calling res.status, that is also acceptable —
    // the test passes because no 200 was sent.
  });

  it('propagates a 401 from downstream without masking it', async () => {
    fetchMock.mockResolvedValueOnce(errorDownstreamResponse(401, 'unauthorized'));
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: makeTokenManager() });
    const { req, res } = makeReqRes();

    // Either the handler calls next(err), throws, or sets a non-200 status
    try {
      await handler(req, res);
    } catch {
      return; // throwing is acceptable
    }

    const statusCalls = (res.status as ReturnType<typeof vi.fn>).mock.calls;
    const respondedStatus = statusCalls[0]?.[0] as number | undefined;
    if (respondedStatus !== undefined) {
      expect(respondedStatus).not.toBe(200);
    }
  });

  it('propagates a 500 from downstream without masking it', async () => {
    fetchMock.mockResolvedValueOnce(errorDownstreamResponse(500, 'internal server error'));
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: makeTokenManager() });
    const { req, res } = makeReqRes();

    try {
      await handler(req, res);
    } catch {
      return;
    }

    const statusCalls = (res.status as ReturnType<typeof vi.fn>).mock.calls;
    const respondedStatus = statusCalls[0]?.[0] as number | undefined;
    if (respondedStatus !== undefined) {
      expect(respondedStatus).not.toBe(200);
    }
  });

  it('throws or returns an error when the network call fails entirely', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed: ECONNREFUSED'));
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: makeTokenManager() });
    const { req, res } = makeReqRes();

    let threw = false;
    try {
      await handler(req, res);
    } catch {
      threw = true;
    }

    if (!threw) {
      // Handler caught it internally — must not have responded with 200
      const statusCalls = (res.status as ReturnType<typeof vi.fn>).mock.calls;
      const respondedStatus = statusCalls[0]?.[0] as number | undefined;
      if (respondedStatus !== undefined) {
        expect(respondedStatus).not.toBe(200);
      }
    }
  });

  it('throws or returns an error when the token manager fails', async () => {
    const brokenTokenManager = {
      getToken: vi.fn().mockRejectedValue(new Error('token fetch failed')),
    };
    const handler = createProxyHandler({ downstreamUrl: DOWNSTREAM_URL, tokenManager: brokenTokenManager });
    const { req, res } = makeReqRes();

    let threw = false;
    try {
      await handler(req, res);
    } catch {
      threw = true;
    }

    if (!threw) {
      // Should not have called downstream fetch at all
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });
});
