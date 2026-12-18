import { safeErrorMeta } from '@canopy/backend-logging';
import { deviceRelayComputerConnectedUrl } from '@canopy/protocol/device-relay';

import { parseDeviceRelayEnvironment } from './config';
import { createLogger, type Logger } from './logger';
import { createDeviceRelayServer, type DeviceRelayServer } from './server';

export interface DeviceRelayProcess {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
}

/**
 * Composition root: reads the environment, starts the relay, and closes it
 * gracefully on SIGTERM or SIGINT. Throws when the environment is invalid.
 */
export async function main(
  environment: NodeJS.ProcessEnv = process.env,
  signals: DeviceRelayProcess = process,
  logger: Logger = createLogger(),
): Promise<DeviceRelayServer> {
  const config = parseDeviceRelayEnvironment(environment);
  const server = await createDeviceRelayServer({
    port: config.port,
    tokenSecret: config.tokenSecret,
    memoryBudgetBytes: config.memoryBudgetBytes,
    maxConnectionAgeMs: config.maxConnectionAgeMs,
    ...(config.revocations === undefined
      ? {}
      : {
          revocations: config.revocations,
          computerConnected: {
            url: deviceRelayComputerConnectedUrl(config.revocations.url),
            secret: config.revocations.secret,
          },
        }),
    liveShareEnabled: config.liveShareEnabled,
    logger,
  });
  const stop = (): void => {
    logger.info('device relay shutting down');
    server.close().catch((error: unknown) => {
      // The injected logger may not redact, so pass message-free fields.
      logger.error('device relay shutdown failed', safeErrorMeta(error));
      process.exitCode = 1;
    });
  };
  signals.on('SIGTERM', stop);
  signals.on('SIGINT', stop);
  return server;
}
