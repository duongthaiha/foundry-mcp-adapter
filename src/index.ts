import appInsights from 'applicationinsights';

// App Insights must be set up before other imports to instrument the process.
// Startup is not blocked if the connection string is absent or init fails.
if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
  try {
    appInsights
      .setup(process.env.APPLICATIONINSIGHTS_CONNECTION_STRING)
      .setAutoCollectRequests(true)
      .setAutoCollectExceptions(true)
      .setAutoCollectConsole(false)
      .start();
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        level: 'warn',
        message: 'Application Insights initialisation failed — continuing without telemetry',
        error: String(err),
        timestamp: new Date().toISOString(),
      }) + '\n',
    );
  }
}

import { loadConfig } from './config';
import { createServer } from './server';
import { logger } from './logger';

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  process.stderr.write(
    JSON.stringify({
      level: 'error',
      message: 'Startup aborted — configuration is invalid',
      error: String(err),
      timestamp: new Date().toISOString(),
    }) + '\n',
  );
  process.exit(1);
}

const app = createServer(config);

app.listen(config.port, '0.0.0.0', () => {
  logger.info('MCP proxy server started', {
    port: config.port,
    env: config.nodeEnv,
    downstream: config.downstreamMcpUrl,
  });
});
