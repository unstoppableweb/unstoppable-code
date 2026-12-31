import { loggerFor } from '@/lib/logger';
import { isBackendApiGatewayIngress } from './config';

const logger = loggerFor('backend-api-gateway');

let configErrorLogged = false;

function logConfigErrorOnce(error: unknown): void {
  if (configErrorLogged) return;
  configErrorLogged = true;
  logger.error('API gateway host check failed; treating as brand ingress', {
    error: error instanceof Error ? error.message : String(error),
  });
}

export function checkBackendApiGatewayIngress(
  headers: Headers,
  onConfigError: (error: unknown) => void = logConfigErrorOnce,
): boolean {
  try {
    return isBackendApiGatewayIngress(headers);
  } catch (error) {
    onConfigError(error);
    return false;
  }
}
