import {
  DEFAULT_DEVICE_RELAY_MEMORY_BUDGET_BYTES,
  MIN_DEVICE_RELAY_MEMORY_BUDGET_BYTES,
} from './limits';

export const DEFAULT_DEVICE_RELAY_PORT = 8080;
export const MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH = 32;
/** Google's front ends close any WebSocket after a day, whatever the setting. */
export const MAX_DEVICE_RELAY_CONNECTION_AGE_SEC = 86_400;

export interface DeviceRelayConfig {
  port: number;
  tokenSecret: string;
  /** Memory the relay's buffers may use; every limit derives from it. */
  memoryBudgetBytes: number;
  /**
   * The load balancer's WebSocket timeout, advertised to clients in `ready`;
   * undefined when nothing in front of the relay limits connection age.
   */
  maxConnectionAgeMs: number | undefined;
}

export class DeviceRelayConfigError extends Error {
  override readonly name = 'DeviceRelayConfigError';
}

function parsePort(value: string | undefined): number {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === '') return DEFAULT_DEVICE_RELAY_PORT;
  if (!/^\d+$/.test(trimmed)) {
    throw new DeviceRelayConfigError('PORT must be an integer.');
  }
  const port = Number(trimmed);
  // `0` binds an ephemeral port, which tests use.
  if (port > 65_535) {
    throw new DeviceRelayConfigError('PORT must be between 0 and 65535.');
  }
  return port;
}

function parseMemoryBudget(value: string | undefined): number {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === '') {
    return DEFAULT_DEVICE_RELAY_MEMORY_BUDGET_BYTES;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_MEMORY_BUDGET_BYTES must be an integer.',
    );
  }
  const budget = Number(trimmed);
  if (budget < MIN_DEVICE_RELAY_MEMORY_BUDGET_BYTES) {
    throw new DeviceRelayConfigError(
      `DEVICE_RELAY_MEMORY_BUDGET_BYTES must be at least ${MIN_DEVICE_RELAY_MEMORY_BUDGET_BYTES}.`,
    );
  }
  return budget;
}

function parseMaxConnectionAge(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_MAX_CONNECTION_AGE_SEC must be an integer.',
    );
  }
  const seconds = Number(trimmed);
  if (seconds < 1 || seconds > MAX_DEVICE_RELAY_CONNECTION_AGE_SEC) {
    throw new DeviceRelayConfigError(
      `DEVICE_RELAY_MAX_CONNECTION_AGE_SEC must be between 1 and ${MAX_DEVICE_RELAY_CONNECTION_AGE_SEC}.`,
    );
  }
  return seconds * 1000;
}

export function parseDeviceRelayEnvironment(
  environment: NodeJS.ProcessEnv,
): DeviceRelayConfig {
  // Trimmed exactly like the web app's minting side, so a trailing newline in
  // a mounted secret file cannot make the two HMAC keys differ.
  const tokenSecret = environment.DEVICE_RELAY_TOKEN_SECRET?.trim() ?? '';
  if (tokenSecret.length < MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH) {
    throw new DeviceRelayConfigError(
      `DEVICE_RELAY_TOKEN_SECRET must be at least ${MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH} characters.`,
    );
  }
  return {
    port: parsePort(environment.PORT),
    tokenSecret,
    memoryBudgetBytes: parseMemoryBudget(
      environment.DEVICE_RELAY_MEMORY_BUDGET_BYTES,
    ),
    maxConnectionAgeMs: parseMaxConnectionAge(
      environment.DEVICE_RELAY_MAX_CONNECTION_AGE_SEC,
    ),
  };
}
