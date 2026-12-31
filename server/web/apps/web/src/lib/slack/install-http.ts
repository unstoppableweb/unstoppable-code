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

export function readSlackInstallStateCookie(request: Request): string | null {
  return readRequestCookie(request, SLACK_INSTALL_STATE_COOKIE);
}

export async function slackInstallFallbackOrigin(
  request: Request,
): Promise<string> {
  const requestOrigin = (await getRequestOrigin()).origin;
  if (resolveBackendApiBase() === LOCAL_BACKEND_API_BASE) {
    return requestOrigin;
  }
  return fallbackSlackLinkFrontendOrigin(request) ?? requestOrigin;
}
