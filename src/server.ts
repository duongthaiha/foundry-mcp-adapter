import express from 'express';
import type { Config } from './config';
import { createApiKeyMiddleware } from './auth';
import { OAuthTokenManager } from './oauth';
import { handleMcpProxy } from './proxy';
import { logger } from './logger';

export function createServer(config: Config): express.Application {
  const app = express();

  // Required for Azure Container Apps — trust the Azure load balancer / reverse proxy
  app.set('trust proxy', 1);

  app.use(express.json({ limit: '10mb' }));

  const tokenManager = new OAuthTokenManager({
    tokenUrl: config.oauthTokenUrl,
    clientId: config.oauthClientId,
    clientSecret: config.oauthClientSecret,
    scope: config.oauthScope,
  });

  // Health endpoint — no auth required (used by Container Apps liveness/readiness probes)
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
  });

  const apiKeyGuard = createApiKeyMiddleware(config.mcpApiKey);

  // MCP proxy endpoint — requires API key
  app.post('/mcp', apiKeyGuard, async (req, res) => {
    await handleMcpProxy(req, res, {
      downstreamUrl: config.downstreamMcpUrl,
      tokenManager,
    });
  });

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not Found' });
  });

  // Global error handler
  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      logger.error('Unhandled server error', { error: err.message });
      res.status(500).json({ error: 'Internal Server Error' });
    },
  );

  return app;
}
