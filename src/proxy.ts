import type { Request, Response } from 'express';
import { logger } from './logger';
import type { OAuthTokenManager } from './oauth';

export interface ProxyConfig {
  downstreamUrl: string;
  tokenManager: OAuthTokenManager;
}

export async function handleMcpProxy(
  req: Request,
  res: Response,
  config: ProxyConfig,
): Promise<void> {
  const { downstreamUrl, tokenManager } = config;

  let token: string;
  try {
    token = await tokenManager.getToken();
  } catch (err) {
    logger.error('Failed to acquire OAuth2 token for downstream request', { error: String(err) });
    res.status(502).json({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Upstream authentication failure' },
      id: null,
    });
    return;
  }

  const requestBody = JSON.stringify(req.body);
  const requestMethod: unknown = req.body?.method;
  logger.info('Forwarding MCP request', {
    downstream: downstreamUrl,
    mcpMethod: typeof requestMethod === 'string' ? requestMethod : undefined,
  });

  let downstreamResponse: Response_global;
  try {
    downstreamResponse = await fetch(downstreamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: requestBody,
    });
  } catch (err) {
    logger.error('Downstream MCP request failed', { error: String(err) });
    res.status(502).json({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Downstream connection error' },
      id: req.body?.id ?? null,
    });
    return;
  }

  const responseBody = await downstreamResponse.text();
  const contentType = downstreamResponse.headers.get('content-type') ?? 'application/json';

  logger.info('Received downstream response', {
    status: downstreamResponse.status,
    contentType,
  });

  res.status(downstreamResponse.status).set('Content-Type', contentType).send(responseBody);
}

// Alias to avoid shadowing the Express Response type above
type Response_global = globalThis.Response;
