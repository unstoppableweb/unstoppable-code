import 'server-only';

export const DEVICE_RELAY_TOKEN_SECRET_MIN_LENGTH = 32;

export interface DeviceRelayConfig {
  relayUrl: string;
  secret: string;
}

type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function normalizeRelayUrl(raw: string | undefined): string | null {
  const value = raw?.trim() ?? '';
  if (value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const secure = url.protocol === 'wss:';
  const loopback = url.protocol === 'ws:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return value.replace(/\/+$/, '');
}

function normalizeSecret(raw: string | undefined): string | null {
  const value = raw?.trim() ?? '';
  return value.length >= DEVICE_RELAY_TOKEN_SECRET_MIN_LENGTH ? value : null;
}

export function readDeviceRelayRevocationsSecret(
  env: RuntimeEnvironment = process.env,
): string | null {
  return normalizeSecret(env.DEVICE_RELAY_REVOCATIONS_SECRET);
}

export function readDeviceRelayConfig(
  env: RuntimeEnvironment = process.env,
): DeviceRelayConfig | null {
  const relayUrl = normalizeRelayUrl(env.DEVICE_RELAY_URL);
  const secret = normalizeSecret(env.DEVICE_RELAY_TOKEN_SECRET);
  if (relayUrl === null || secret === null) return null;
  return { relayUrl, secret };
}
