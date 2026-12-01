import {
  createBackendLogger,
  type BackendLogger,
} from '@canopy/backend-logging';

type LogMeta = Record<string, unknown>;

export type WebLogger = BackendLogger;

const baseLogger = createBackendLogger({
  defaults: { appType: 'web', service: 'canopy-web' },
});

export function loggerFor(scope: string, meta?: LogMeta): WebLogger {
  return baseLogger.child({ ...(meta ?? {}), scope });
}

export const logger = loggerFor('web');
