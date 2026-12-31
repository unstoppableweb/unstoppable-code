import { createBackendLogger } from '@canopy/backend-logging';

import type { Logger } from '../logger';
import type { DeviceRelayProcess } from '../main';
import { parsePipelineRelayEnvironment } from './config';
import { createPipelineRelayServer, type PipelineRelayServer } from './server';

function createPipelineRelayLogger(): Logger {
  return createBackendLogger({
    defaults: { appType: 'pipeline-relay', service: 'canopy-pipeline-relay' },
  });
}

export async function main(
  environment: NodeJS.ProcessEnv = process.env,
  signals: DeviceRelayProcess = process,
  logger: Logger = createPipelineRelayLogger(),
): Promise<PipelineRelayServer> {
  const config = parsePipelineRelayEnvironment(environment);
  const server = await createPipelineRelayServer({
    port: config.port,
    tokenSecret: config.tokenSecret,
    logger,
  });
  const stop = (): void => {
    logger.info('pipeline relay shutting down');
    server.close().catch((error: unknown) => {
      logger.error('pipeline relay shutdown failed', { error });
      process.exitCode = 1;
    });
  };
  signals.on('SIGTERM', stop);
  signals.on('SIGINT', stop);
  return server;
}
