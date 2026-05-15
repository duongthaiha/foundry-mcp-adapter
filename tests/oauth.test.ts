/**
 * tests/oauth.test.ts
 *
 * Unit tests for src/oauth.ts — OAuth2 client-credentials token manager.
 *
 * Expected module interface (Tank to implement):
 *   export interface OAuthConfig {
 *     tokenUrl: string;
 *     clientId: string;
 *     clientSecret: string;
 *     scope: string;
 *   }
 *
 *   export class OAuthTokenManager {
 *     constructor(config: OAuthConfig);
 *     async getToken(): Promise<string>;
 *   }
 *
 * Token caching rule: re-use a cached token until it is within TOKEN_EXPIRY_BUFFER_SECONDS
 * (e.g., 60 s) of expiry, then fetch a new one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OAuthTokenManager } from '../src/oauth.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BASE_CONFIG = {
  tokenUrl: 'https://login.example.com/token',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  scope: 'https://example.com/.default',
};

/** Build a mock fetch response for a successful token endpoint. */
function mockTokenResponse(token: string, expiresInSeconds: number): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      access_token: token,
      token_type: 'Bearer',
      expires_in: expiresInSeconds,
    }),
  } as unknown as Response;
}

/** Build a mock fetch response that simulates a server-side error. */
function mockErrorResponse(status: number, body: string): Response {
  return {
    ok: false,
    status,
    text: async () => body,
  } as unknown as Response;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OAuthTokenManager', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // Happy-path token acquisition
  // -------------------------------------------------------------------------

  it('fetches and returns an access token on first call', async () => {
    fetchMock.mockResolvedValueOnce(mockTokenResponse('token-aaa', 3600));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    const token = await manager.getToken();

    expect(token).toBe('token-aaa');
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe(BASE_CONFIG.tokenUrl);
    expect(opts?.method?.toUpperCase()).toBe('POST');
  });

  it('uses client_credentials grant type in the token request', async () => {
    fetchMock.mockResolvedValueOnce(mockTokenResponse('token-bbb', 3600));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    await manager.getToken();

    const [, opts] = fetchMock.mock.calls[0];
    const body: string = opts?.body?.toString() ?? '';
    expect(body).toContain('grant_type=client_credentials');
    expect(body).toContain('client_id=client-id');
    expect(body).toContain('scope=');
  });

  it('does not include client_secret in the resolved token string', async () => {
    fetchMock.mockResolvedValueOnce(mockTokenResponse('opaque-token-xyz', 3600));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    const token = await manager.getToken();

    expect(token).not.toContain(BASE_CONFIG.clientSecret);
  });

  // -------------------------------------------------------------------------
  // Caching behaviour
  // -------------------------------------------------------------------------

  it('returns the cached token on subsequent calls without re-fetching', async () => {
    fetchMock.mockResolvedValueOnce(mockTokenResponse('cached-token', 3600));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    const first = await manager.getToken();
    const second = await manager.getToken();

    expect(first).toBe('cached-token');
    expect(second).toBe('cached-token');
    expect(fetchMock).toHaveBeenCalledOnce(); // only one fetch
  });

  it('refreshes the token when it has expired', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(mockTokenResponse('first-token', 3600))
      .mockResolvedValueOnce(mockTokenResponse('refreshed-token', 3600));

    const manager = new OAuthTokenManager(BASE_CONFIG);

    const first = await manager.getToken();
    expect(first).toBe('first-token');

    // Advance time past expiry (3600 s + buffer)
    vi.advanceTimersByTime(3700 * 1000);

    const refreshed = await manager.getToken();
    expect(refreshed).toBe('refreshed-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refreshes the token when it is within the expiry buffer window', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(mockTokenResponse('near-expiry-token', 120)) // 2-minute token
      .mockResolvedValueOnce(mockTokenResponse('new-token-after-buffer', 3600));

    const manager = new OAuthTokenManager(BASE_CONFIG);

    await manager.getToken(); // primes cache

    // Advance into the buffer window (e.g., 90 s into a 120-s token means <60 s left)
    vi.advanceTimersByTime(90 * 1000);

    const token = await manager.getToken();
    expect(token).toBe('new-token-after-buffer');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // -------------------------------------------------------------------------
  // Error handling — downstream / network failures
  // -------------------------------------------------------------------------

  it('throws an error when the token endpoint returns a non-2xx response', async () => {
    fetchMock.mockResolvedValueOnce(mockErrorResponse(401, 'unauthorized'));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    await expect(manager.getToken()).rejects.toThrow();
  });

  it('throws an error (not a silent fallback) on a 500 from the token endpoint', async () => {
    fetchMock.mockResolvedValueOnce(mockErrorResponse(500, 'internal server error'));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    await expect(manager.getToken()).rejects.toThrow();
  });

  it('throws an error when the network call rejects (e.g., DNS failure)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND'));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    await expect(manager.getToken()).rejects.toThrow();
  });

  it('does not return an empty string or undefined instead of throwing on failure', async () => {
    fetchMock.mockResolvedValueOnce(mockErrorResponse(503, 'service unavailable'));
    const manager = new OAuthTokenManager(BASE_CONFIG);

    let result: string | undefined;
    try {
      result = await manager.getToken();
    } catch {
      // expected — error was thrown, test passes
      return;
    }
    // If no error was thrown, ensure we did not get a falsy token silently
    expect(result).toBeTruthy();
    // Fail explicitly if a falsy value was returned without an error
    if (!result) {
      throw new Error('getToken() returned a falsy value instead of throwing');
    }
  });
});
