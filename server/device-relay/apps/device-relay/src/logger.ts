import {
  createBackendLogger,
  type BackendLogger,
} from '@canopy/backend-logging';

export type Logger = Pick<BackendLogger, 'error' | 'info' | 'warn'>;

export function createLogger(): Logger {
  return createBackendLogger({
    defaults: { appType: 'device-relay', service: 'canopy-device-relay' },
  });
}
