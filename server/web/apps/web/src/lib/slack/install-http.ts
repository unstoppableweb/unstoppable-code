// ---------------------------------------------------------------------------
// Request glue for the "Add to Slack" routes (CAN-7689). The routes stay thin:
// they read request facts here, call `app-install.ts`, and return the response
// it builds. Kept apart from `app-install.ts` so its golden stays free of
// request, brand and session imports.
// ---------------------------------------------------------------------------

import {
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
} from '@/lib/backend-api/config';
import {
  resolveSplitCompletionRouting,
  type GitHubCloudInstallRoutingResult,
} from '@/lib/github/cloud-install-state';
import {
  getRawRequestHostFromHeaders,
  getRequestOrigin,
} from '@/lib/request-origin';
import {
  SLACK_INSTALL_CALLBACK_ROUTE_SUFFIX,
  SLACK_INSTALL_CALLBACK_SAME_ORIGIN_PATH,
  SLACK_INSTALL_FROM_PARAM,
} from '@/lib/slack/app-install';
import { SLACK_INSTALL_STATE_COOKIE } from '@/lib/slack/install-state';
import {
  fallbackSlackLinkFrontendOrigin,
  readRequestCookie,
} from '@/lib/slack/link/http';

/**
 * The completion and frontend routing for an install started by this request.
 *
 * Split is decided from `resolveBackendApiBase()` alone, never from gateway
 * ingress: the lander and the callback decide it that way, so the start must
 * too (a start that reaches the pod through the gateway with the env switch
 * off is treated as same-origin and fails closed). A top-level link sends no
 * `Origin`, so in a split deployment the page origin comes from `?from=`,
 * which must exactly match an allowed client origin.
 */
export async function resolveSlackInstallRouting(
  request: Request,
): Promise<GitHubCloudInstallRoutingResult> {
  const from = new URL(request.url).searchParams.get(SLACK_INSTALL_FROM_PARAM);
  return resolveSplitCompletionRouting(
    {
      requestOrigin: (await getRequestOrigin()).origin,
      requestHost: getRawRequestHostFromHeaders(request),
      originHeader: request.headers.get('origin') ?? (from || null),
    },
    {
      sameOriginPath: SLACK_INSTALL_CALLBACK_SAME_ORIGIN_PATH,
      routeSuffix: SLACK_INSTALL_CALLBACK_ROUTE_SUFFIX,
    },
  );
}

/** The install nonce cookie's value from the request, or `null`. */
export function readSlackInstallStateCookie(request: Request): string | null {
  return readRequestCookie(request, SLACK_INSTALL_STATE_COOKIE);
}

/**
 * Where a start or callback returns when it has no verified, trusted page
 * origin. Same-origin deployment: this request's own resolved origin (the
 * page's). Split deployment: the brand's configured canonical origin, never a
 * value from the request, else the resolved origin, which on the untrusted
 * API host is the `BETTER_AUTH_URL` origin.
 */
export async function slackInstallFallbackOrigin(
  request: Request,
): Promise<string> {
  const requestOrigin = (await getRequestOrigin()).origin;
  if (resolveBackendApiBase() === LOCAL_BACKEND_API_BASE) {
    return requestOrigin;
  }
  return fallbackSlackLinkFrontendOrigin(request) ?? requestOrigin;
}
