import { createHmac, timingSafeEqual } from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { logger } from './logger';

// Use HMAC digests of equal length so timingSafeEqual never throws on length mismatch
// while still being safe against timing attacks.
const HMAC_SECRET = 'foundry-mcp-adapter-key-compare';

function hmacDigest(value: string): Buffer {
  return createHmac('sha256', HMAC_SECRET).update(value, 'utf8').digest();
}

export function createApiKeyMiddleware(expectedKey: string) {
  const expectedDigest = hmacDigest(expectedKey);

  return function apiKeyMiddleware(req: Request, res: Response, next: NextFunction): void {
    const providedKey = req.headers['x-api-key'];

    if (!providedKey || typeof providedKey !== 'string') {
      logger.warn('Missing x-api-key header', { path: req.path, method: req.method });
      res.status(401).json({ error: 'Unauthorized', message: 'Missing x-api-key header' });
      return;
    }

    const providedDigest = hmacDigest(providedKey);
    const valid = timingSafeEqual(expectedDigest, providedDigest);

    if (!valid) {
      logger.warn('Invalid x-api-key', { path: req.path, method: req.method });
      res.status(401).json({ error: 'Unauthorized', message: 'Invalid API key' });
      return;
    }

    next();
  };
}
