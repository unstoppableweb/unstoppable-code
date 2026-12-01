import { isBackendApiAgentPrefixEnabledForAnonymous } from '@/lib/feature-flags/backend-api-agent-prefix';
import { SERVER_ONLY_FEATURE_FLAGS } from '@/lib/feature-flags/server-only';
import { loggerFor } from '@/lib/logger';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';
import {
  BACKEND_API_SESSION_SCOPE_HEADER,
  isTrustedSessionScopeHeader,
} from './session-scope';
import {
  configuredBackendApiCookieDomain,
  isHostUnderCookieDomain,
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
  switchableBackendApiBase,
} from './config';

/** Page render never waits longer than this on LaunchDarkly. */
export const BACKEND_API_AGENT_PREFIX_FLAG_TIMEOUT_MS = 250;
const FLAG_WARNING_INTERVAL_MS = 60_000;
let lastFlagWarningAt = Number.NEGATIVE_INFINITY;

/** At most one warning per process per minute. */
function warnFlagRead(outcome: 'timeout' | 'error'): void {
  const now = Date.now();
  if (now - lastFlagWarningAt < FLAG_WARNING_INTERVAL_MS) return;
  lastFlagWarningAt = now;
  loggerFor('backend-api-browser-base').warn('Rollout flag read failed', {
    flag: SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled.key,
    outcome,
  });
}

/**
 * The rollout flag for this request; false when slow, failing, or off. With
 * `warn` (the proxy's session move), a slow or failing read is logged.
 */
export async function agentPrefixFlagWithinBound(
  options: { warn?: boolean } = {},
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(
      () => resolve('timeout'),
      BACKEND_API_AGENT_PREFIX_FLAG_TIMEOUT_MS,
    );
  });
  try {
    const enabled = await Promise.race([
      isBackendApiAgentPrefixEnabledForAnonymous(),
      timeout,
    ]);
    if (enabled !== 'timeout') return enabled;
    if (options.warn) warnFlagRead('timeout');
    return false;
  } catch {
    if (options.warn) warnFlagRead('error');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Backend base the root layout publishes to the browser, decided per request.
 *
 * The env switch wins. Otherwise a valid prefix with gateway hosts configured
 * is advertised only while `canopy-web-backend-api-agent-prefix` is on, so the
 * browser moves to (and back from) the gateway without a redeploy, and only
 * when the proxy's {@link BACKEND_API_SESSION_SCOPE_HEADER} says the visitor's
 * session reaches the parent cookie domain and the request host is under it
 * (`canopy.dev` cannot send the gateway cookies). Only a value signed with
 * this deployment's secret counts: matcher-excluded paths (for example a
 * `/_next/static/*` 404) render this layout without the proxy stripping the
 * header, so a client-sent copy must not verify. A slow, failing, or off flag
 * keeps same-origin `/api`. Server-side callers keep using
 * `resolveBackendApiBase()`, which follows the env switch alone.
 */
export async function resolveBrowserBackendApiBase(
  requestHeaders: Headers,
): Promise<string> {
  const active = resolveBackendApiBase();
  if (active !== LOCAL_BACKEND_API_BASE) return active;
  const candidate = switchableBackendApiBase();
  const cookieDomain = configuredBackendApiCookieDomain();
  if (
    !candidate ||
    !cookieDomain ||
    !isTrustedSessionScopeHeader(
      requestHeaders.get(BACKEND_API_SESSION_SCOPE_HEADER),
    ) ||
    !isHostUnderCookieDomain(
      getRawRequestHostFromHeaders({ headers: requestHeaders }),
      cookieDomain,
    )
  ) {
    return LOCAL_BACKEND_API_BASE;
  }
  return (await agentPrefixFlagWithinBound())
    ? candidate
    : LOCAL_BACKEND_API_BASE;
}
