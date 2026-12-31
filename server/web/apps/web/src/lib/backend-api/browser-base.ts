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

export const BACKEND_API_AGENT_PREFIX_FLAG_TIMEOUT_MS = 250;
const FLAG_WARNING_INTERVAL_MS = 60_000;
let lastFlagWarningAt = Number.NEGATIVE_INFINITY;

function warnFlagRead(outcome: 'timeout' | 'error'): void {
  const now = Date.now();
  if (now - lastFlagWarningAt < FLAG_WARNING_INTERVAL_MS) return;
  lastFlagWarningAt = now;
  loggerFor('backend-api-browser-base').warn('Rollout flag read failed', {
    flag: SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled.key,
    outcome,
  });
}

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
