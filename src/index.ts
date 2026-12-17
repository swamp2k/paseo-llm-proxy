import { loadConfig } from './config.js';
import { createProxyServer } from './server.js';

async function main() {
  const config = loadConfig();

  if (!config.allowUnauthenticated && config.apiKeys.size === 0) {
    console.error(
      'ERROR: Set PROXY_API_KEY (or APP_API_KEYS), or explicitly set ALLOW_UNAUTHENTICATED=true for local dev.',
    );
    process.exit(1);
  }

  const app = await createProxyServer({ config, logger: true });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down paseo-llm-proxy');
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    {
      host: config.host,
      port: config.port,
      paseoHost: config.paseoHost,
      defaultPaseoModel: config.defaultPaseoModel,
      maxConcurrent: config.maxConcurrent,
      rateLimitRpm: config.rateLimitRpm,
      configuredKeys: config.apiKeys.size,
    },
    'paseo-llm-proxy listening',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
