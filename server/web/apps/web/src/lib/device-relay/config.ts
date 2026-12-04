import 'server-only';

/**
 * Device relay runtime configuration (device-to-device remote control).
 *
 * Both values are optional at boot: when either is missing or invalid the
 * token route answers 503 `device_relay_not_configured` and the rest of the
 * app is unaffected. See docs/web-secrets-and-config.md ("Device relay token
 * signing").
 */

/** Shortest accepted HMAC secret, in characters. */
export const DEVICE_RELAY_TOKEN_SECRET_MIN_LENGTH = 32;

export interface DeviceRelayConfig {
  /** Base `wss://` URL desktops connect to. */
  relayUrl: string;
  /** HMAC-SHA256 key shared with the relay service. */
  secret: string;
}

type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Accept `wss:` everywhere and plain `ws:` only for a loopback relay used in
 * local development. Returns the configured URL without a trailing slash.
 */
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

/**
 * Bearer secret the relay presents when it pulls the revoked-token list
 * (CAN-7468); null while unset, which keeps the pull route refusing.
 */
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
