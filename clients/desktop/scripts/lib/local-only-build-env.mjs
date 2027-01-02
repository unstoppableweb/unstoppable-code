const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export const LOCAL_ONLY_BUILD_ENV = 'CANOPY_LOCAL_ONLY';
export const SELF_HOST_BUILD_ENV = 'CANOPY_SELF_HOST';

const HTTP_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function readTruthy(env, name) {
  const value = env[name];
  if (typeof value !== 'string') {
    return false;
  }
  return TRUE_VALUES.has(value.trim().toLowerCase());
}

function assertOneProfile(env) {
  if (
    readTruthy(env, LOCAL_ONLY_BUILD_ENV) &&
    readTruthy(env, SELF_HOST_BUILD_ENV)
  ) {
    throw new Error(
      `${LOCAL_ONLY_BUILD_ENV} and ${SELF_HOST_BUILD_ENV} are both set. ` +
        'Set one of them: a build is either local-only or self-host.',
    );
  }
}

export function readLocalOnlyBuildEnv(env = process.env) {
  assertOneProfile(env);
  return readTruthy(env, LOCAL_ONLY_BUILD_ENV);
}

export function readSelfHostBuildEnv(env = process.env) {
  assertOneProfile(env);
  return readTruthy(env, SELF_HOST_BUILD_ENV);
}

export function assertSelfHostCloudBaseUrl(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error(
      'CANOPY_CLOUD_BASE_URL must be set for a self-host build. Set it to ' +
        'your server’s address, for example https://canopy.example.com.',
    );
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      `CANOPY_CLOUD_BASE_URL is not a valid URL: ${trimmed}. Set it to your ` +
        'server’s address, for example https://canopy.example.com.',
    );
  }
  if (url.protocol === 'http:') {
    if (!HTTP_LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
      throw new Error(
        `CANOPY_CLOUD_BASE_URL must use https unless the server runs on this ` +
          `computer (localhost): ${trimmed}. Put the server behind TLS and ` +
          'use its https address.',
      );
    }
  } else if (url.protocol !== 'https:') {
    throw new Error(
      `CANOPY_CLOUD_BASE_URL must be an https address: ${trimmed}.`,
    );
  }
  if (url.username || url.password) {
    throw new Error(
      'CANOPY_CLOUD_BASE_URL must not include a user name or password. ' +
        'Remove them from the address.',
    );
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error(
      `CANOPY_CLOUD_BASE_URL must be the server’s origin, with no path: ` +
        `${trimmed}. Remove "${url.pathname}".`,
    );
  }
  if (
    url.search ||
    url.hash ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new Error(
      `CANOPY_CLOUD_BASE_URL must not include a query or fragment: ` +
        `${trimmed}. Remove everything after the host and port.`,
    );
  }
  return url.origin;
}

export function readCloudBaseUrlForBundle(env = process.env) {
  if (readLocalOnlyBuildEnv(env)) {
    return '';
  }
  if (readSelfHostBuildEnv(env)) {
    return assertSelfHostCloudBaseUrl(env.CANOPY_CLOUD_BASE_URL);
  }
  return env.CANOPY_CLOUD_BASE_URL ?? '';
}

export function readLaunchDarklyClientSideIdForBundle(env = process.env) {
  if (readLocalOnlyBuildEnv(env) || readSelfHostBuildEnv(env)) {
    return '';
  }
  const value = env.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID?.trim() ?? '';
  return value === 'off' ? '' : value;
}
