import {
  brandWebHostnames,
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
} from './backend-api/config';

const DEFAULT_LOCAL_AUTH_URL = 'http://localhost:3000';

function addUrlHost(target: Set<string>, value: string | undefined): void {
  if (!value) return;
  try {
    target.add(new URL(value).host);
  } catch {
    // Ignore malformed optional setup values; Better Auth will still validate
    // the fallback host and surface invalid callback origins at runtime.
  }
}

function addUrlOrigin(target: Set<string>, value: string | undefined): void {
  if (!value) return;
  try {
    target.add(new URL(value).origin);
  } catch {
    // See addUrlHost.
  }
}

export function authBaseURLConfig(): {
  allowedHosts: string[];
  fallback: string;
} {
  const fallback = process.env.BETTER_AUTH_URL || DEFAULT_LOCAL_AUTH_URL;
  const allowedHosts = new Set<string>();

  addUrlHost(allowedHosts, fallback);
  addUrlHost(allowedHosts, process.env.CANOPY_DEV_GITHUB_AUTH_BASE_URL);
  addUrlHost(allowedHosts, process.env.CANOPY_DEV_PUBLIC_WEB_BASE_URL);
  const backendBase = resolveBackendApiBase();
  if (backendBase !== LOCAL_BACKEND_API_BASE) {
    addUrlHost(allowedHosts, backendBase);
  }
  for (const hostname of brandWebHostnames()) {
    allowedHosts.add(hostname);
  }

  if (process.env.NODE_ENV !== 'production') {
    allowedHosts.add('localhost:*');
    allowedHosts.add('127.0.0.1:*');
  }

  return {
    allowedHosts: [...allowedHosts],
    fallback,
  };
}

/** Defaults to the env-selected backend; the gateway instance passes its own. */
export function authTrustedOrigins(
  backendBase: string = resolveBackendApiBase(),
): string[] {
  const origins = new Set<string>();

  addUrlOrigin(origins, process.env.BETTER_AUTH_URL);
  addUrlOrigin(origins, process.env.CANOPY_DEV_GITHUB_AUTH_BASE_URL);
  addUrlOrigin(origins, process.env.CANOPY_DEV_PUBLIC_WEB_BASE_URL);
  if (backendBase !== LOCAL_BACKEND_API_BASE) {
    addUrlOrigin(origins, backendBase);
  }
  for (const hostname of brandWebHostnames()) {
    origins.add(`https://${hostname}`);
  }

  if (process.env.NODE_ENV !== 'production') {
    origins.add('http://localhost:*');
    origins.add('http://127.0.0.1:*');
  }

  return [...origins];
}
