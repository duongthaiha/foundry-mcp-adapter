export interface Config {
  port: number;
  mcpApiKey: string;
  oauthTokenUrl: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope?: string;
  downstreamMcpUrl: string;
  appInsightsConnectionString?: string;
  nodeEnv: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Required environment variable "${name}" is not set`);
  }
  return value;
}

export function loadConfig(): Config {
  return {
    port: parseInt(process.env.PORT ?? '3000', 10),
    mcpApiKey: requireEnv('MCP_API_KEY'),
    oauthTokenUrl: requireEnv('OAUTH_TOKEN_URL'),
    oauthClientId: requireEnv('OAUTH_CLIENT_ID'),
    oauthClientSecret: requireEnv('OAUTH_CLIENT_SECRET'),
    oauthScope: process.env.OAUTH_SCOPE,
    downstreamMcpUrl: requireEnv('DOWNSTREAM_MCP_URL'),
    appInsightsConnectionString: process.env.APPLICATIONINSIGHTS_CONNECTION_STRING,
    nodeEnv: process.env.NODE_ENV ?? 'development',
  };
}
