/**
 * tests/auth.test.ts
 *
 * Unit tests for src/auth.ts — API-key validation middleware.
 *
 * Module interface (implemented by Tank):
 *   export function createApiKeyMiddleware(expectedKey: string):
 *     (req: Request, res: Response, next: NextFunction) => void
 *
 * The factory accepts the expected key at construction time (key is loaded
 * from config / env by the server bootstrap, not by the middleware itself).
 */

import { describe, it, expect, vi } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import { createApiKeyMiddleware } from '../src/auth.js';

function makeMocks(headers: Record<string, string> = {}) {
  const req = { headers } as unknown as Request;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
  const next = vi.fn() as unknown as NextFunction;
  return { req, res, next };
}

describe('createApiKeyMiddleware', () => {
  const VALID_KEY = 'test-api-key-abc123';

  it('calls next() when x-api-key header matches the configured key', () => {
    const middleware = createApiKeyMiddleware(VALID_KEY);
    const { req, res, next } = makeMocks({ 'x-api-key': VALID_KEY });

    middleware(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('returns 401 when x-api-key header is missing', () => {
    const middleware = createApiKeyMiddleware(VALID_KEY);
    const { req, res, next } = makeMocks({});

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(String) }),
    );
  });

  it('returns 401 when x-api-key header is an empty string', () => {
    const middleware = createApiKeyMiddleware(VALID_KEY);
    const { req, res, next } = makeMocks({ 'x-api-key': '' });

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('returns 401 when x-api-key header is incorrect', () => {
    const middleware = createApiKeyMiddleware(VALID_KEY);
    const { req, res, next } = makeMocks({ 'x-api-key': 'wrong-key' });

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('does not reflect the valid key or the provided key in the error response', () => {
    const middleware = createApiKeyMiddleware(VALID_KEY);
    const { req, res, next } = makeMocks({ 'x-api-key': 'attacker-key' });

    middleware(req, res, next);

    const jsonArg = (res.json as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    const serialised = JSON.stringify(jsonArg ?? '');
    expect(serialised).not.toContain(VALID_KEY);
    expect(serialised).not.toContain('attacker-key');
  });

  it('returns 401 for every request when the configured key is an empty string', () => {
    // Simulates misconfiguration: key was empty at bootstrap time.
    // No request should be granted access in this state.
    const middleware = createApiKeyMiddleware('');
    const { req, res, next } = makeMocks({ 'x-api-key': VALID_KEY });

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });
});
