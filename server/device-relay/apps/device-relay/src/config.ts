import {
  DEFAULT_DEVICE_RELAY_MEMORY_BUDGET_BYTES,
  MIN_DEVICE_RELAY_MEMORY_BUDGET_BYTES,
} from './limits';

export const DEFAULT_DEVICE_RELAY_PORT = 8080;
export const MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH = 32;
export const MAX_DEVICE_RELAY_CONNECTION_AGE_SEC = 86_400;

export interface DeviceRelayConfig {
  port: number;
  tokenSecret: string;
  memoryBudgetBytes: number;
  maxConnectionAgeMs: number | undefined;
  revocations: { url: string; secret: string } | undefined;
  liveShareEnabled: boolean;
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

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  );
}

function parseRevocations(
  environment: NodeJS.ProcessEnv,
): DeviceRelayConfig['revocations'] {
  const url = environment.DEVICE_RELAY_REVOCATIONS_URL?.trim() ?? '';
  const secret = environment.DEVICE_RELAY_REVOCATIONS_SECRET?.trim() ?? '';
  if (url === '' && secret === '') return undefined;
  if (url === '' || secret === '') {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_REVOCATIONS_URL and DEVICE_RELAY_REVOCATIONS_SECRET must be set together.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_REVOCATIONS_URL must be a URL.',
    );
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  ) {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_REVOCATIONS_URL must be an https URL; http is allowed only for a loopback host.',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_REVOCATIONS_URL must not carry credentials; the secret is set on its own.',
    );
  }
  if (secret.length < MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH) {
    throw new DeviceRelayConfigError(
      `DEVICE_RELAY_REVOCATIONS_SECRET must be at least ${MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH} characters.`,
    );
  }
  return { url, secret };
}

function parseLiveShareEnabled(
  value: string | undefined,
  revocations: DeviceRelayConfig['revocations'],
): boolean {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '' || trimmed === 'false') return false;
  if (trimmed !== 'true') {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_LIVE_SHARE_ENABLED must be true or false.',
    );
  }
  if (revocations === undefined) {
    throw new DeviceRelayConfigError(
      'DEVICE_RELAY_LIVE_SHARE_ENABLED needs DEVICE_RELAY_REVOCATIONS_URL and DEVICE_RELAY_REVOCATIONS_SECRET.',
    );
  }
  return true;
}

export function parseDeviceRelayEnvironment(
  environment: NodeJS.ProcessEnv,
): DeviceRelayConfig {
  const tokenSecret = environment.DEVICE_RELAY_TOKEN_SECRET?.trim() ?? '';
  if (tokenSecret.length < MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH) {
    throw new DeviceRelayConfigError(
      `DEVICE_RELAY_TOKEN_SECRET must be at least ${MIN_DEVICE_RELAY_TOKEN_SECRET_LENGTH} characters.`,
    );
  }
  const revocations = parseRevocations(environment);
  return {
    port: parsePort(environment.PORT),
    tokenSecret,
    memoryBudgetBytes: parseMemoryBudget(
      environment.DEVICE_RELAY_MEMORY_BUDGET_BYTES,
    ),
    maxConnectionAgeMs: parseMaxConnectionAge(
      environment.DEVICE_RELAY_MAX_CONNECTION_AGE_SEC,
    ),
    revocations,
    liveShareEnabled: parseLiveShareEnabled(
      environment.DEVICE_RELAY_LIVE_SHARE_ENABLED,
      revocations,
    ),
  };
}
