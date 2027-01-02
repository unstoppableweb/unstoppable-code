export interface OctokitClientOptions {
  auth: string;
  baseUrl?: string;
}

export interface OctokitClientLog {
  debug: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

export interface OctokitBrokerClientOptions {
  authStrategy: () => unknown;
  log: OctokitClientLog;
  baseUrl?: string;
}

export function buildOctokitClientOptions(
  auth: string,
  baseUrl?: string,
): OctokitClientOptions {
  if (typeof baseUrl === 'string' && baseUrl.length > 0) {
    return { auth, baseUrl };
  }
  return { auth };
}

function resolveE2eGithubApiBaseUrl(): string | undefined {
  if (__CANOPY_E2E__) {
    return process.env.CANOPY_GITHUB_API_BASE_URL;
  }
  return undefined;
}

export function resolveOctokitClientOptions(
  auth: string,
): OctokitClientOptions {
  return buildOctokitClientOptions(auth, resolveE2eGithubApiBaseUrl());
}

export function resolveOctokitBrokerClientOptions(
  authStrategy: () => unknown,
  log: OctokitClientLog,
): OctokitBrokerClientOptions {
  const baseUrl = resolveE2eGithubApiBaseUrl();
  return typeof baseUrl === 'string' && baseUrl.length > 0
    ? { authStrategy, log, baseUrl }
    : { authStrategy, log };
}
