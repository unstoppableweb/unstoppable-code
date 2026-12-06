// ---------------------------------------------------------------------------
// Request glue for the Sign in with Slack routes (CAN-7606). The routes stay
// thin: they read the session and request facts here, call `start.ts` or
// `link-service.ts`, and serialize the result.
// ---------------------------------------------------------------------------

import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { checkBackendApiGatewayIngress } from '@/lib/backend-api/gateway-ingress';
import {
  getDefaultBrand,
  resolveBrandForCurrentHeaders,
  resolveBrandFromHost,
} from '@/lib/brand';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import {
  resolveSplitCompletionRouting,
  type GitHubCloudInstallRoutingResult,
} from '@/lib/github/cloud-install-state';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { isAgentConnectionBrand } from '@/lib/oauth-server/contract';
import {
  canonicalOriginFor,
  oauthServerIdentityFor,
  type OAuthServerIdentity,
} from '@/lib/oauth-server/issuer';
import {
  getRawRequestHostFromHeaders,
  getRequestOrigin,
} from '@/lib/request-origin';
import {
  readSlackForwardedTeamIds,
  readSlackLinkConfig,
} from '@/lib/slack/config';
import {
  getCurrentBrowserSessionRowId,
  getCurrentSessionUser,
} from '@/lib/session-user';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { SlackHandoffStart } from './handoff';
import {
  completeSlackLink,
  type SlackLinkCallbackResult,
  type SlackLinkSession,
} from './link-service';
import { slackLinkStoreFor } from '../channel-tables/links';
import { readSlackTableMode } from '../channel-tables/mode';
import { defaultSlackOidcDeps } from './oidc';
import {
  SLACK_LINK_CALLBACK_ROUTE_SUFFIX,
  SLACK_LINK_CALLBACK_SAME_ORIGIN_PATH,
  SLACK_LINK_STATE_COOKIE,
  clearSlackLinkStateCookie,
  parseSlackLinkStartBody,
  startSlackLink,
  type SlackLinkStartBody,
  type SlackLinkStartResult,
} from './start';

/** The fixed page every callback returns to. */
export const SLACK_LINK_RETURN_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

/** The completion and frontend routing for a start on this request. */
export async function resolveSlackLinkRouting(
  request: Request,
): Promise<GitHubCloudInstallRoutingResult> {
  return resolveSplitCompletionRouting(
    {
      requestOrigin: (await getRequestOrigin()).origin,
      requestHost: getRawRequestHostFromHeaders(request),
      gatewayIngress: checkBackendApiGatewayIngress(request.headers),
      originHeader: request.headers.get('origin'),
    },
    {
      sameOriginPath: SLACK_LINK_CALLBACK_SAME_ORIGIN_PATH,
      routeSuffix: SLACK_LINK_CALLBACK_ROUTE_SUFFIX,
    },
  );
}

function linkIdentityFor(brand: string): OAuthServerIdentity | null {
  return isAgentConnectionBrand(brand) ? oauthServerIdentityFor(brand) : null;
}

/** Runs the start service with the production deps. */
export async function startSlackLinkForRequest(
  request: Request,
  input: {
    readonly user: CurrentAccountUser;
    readonly sessionId: string;
    readonly body: SlackLinkStartBody;
    readonly routing: Extract<
      GitHubCloudInstallRoutingResult,
      { ok: true }
    >['routing'];
  },
): Promise<SlackLinkStartResult> {
  return startSlackLink(
    {
      userId: input.user.id,
      sessionId: input.sessionId,
      body: input.body,
      routing: input.routing,
      brand: resolveBrandForCurrentHeaders(request.headers)?.id ?? null,
    },
    {
      // One table set per request (CAN-9008).
      store: slackLinkStoreFor(await readSlackTableMode()),
      config: readSlackLinkConfig,
      gateEnabled: () => isSlackMentionsEnabledFor(input.user),
      brandLinkable: (brand) => linkIdentityFor(brand) !== null,
    },
  );
}

/**
 * Tries to start Sign in with Slack for a desktop hand-off on this request
 * (`/slack/connect?intent=…`). It starts only where the start route would:
 * a signed-in browser session and same-origin routing. A split deployment
 * needs the page's own origin, so there, and without a session row, the
 * intent goes to the page instead, unspent.
 */
export async function startSlackLinkHandoff(
  request: Request,
  intent: string,
): Promise<SlackHandoffStart> {
  const body = parseSlackLinkStartBody({ intent });
  if (!body) return { kind: 'refused', reason: 'intent_invalid' };
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return { kind: 'page' };
  const routing = await resolveSlackLinkRouting(request);
  if (!routing.ok) return { kind: 'page' };
  const sessionId = await getCurrentBrowserSessionRowId(request, auth.user.id);
  if (sessionId === null) return { kind: 'page' };
  const result = await startSlackLinkForRequest(request, {
    user: auth.user,
    sessionId: String(sessionId),
    body,
    routing: routing.routing,
  });
  return result.ok
    ? {
        kind: 'started',
        authorizeUrl: result.authorizeUrl,
        cookie: result.cookie,
      }
    : { kind: 'refused', reason: result.reason };
}

/** The named cookie's non-empty value from the request, or `null`. */
export function readRequestCookie(
  request: Request,
  name: string,
): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      const value = part.slice(separator + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/** The state cookie's value from the request, or `null`. */
export function readSlackLinkStateCookie(request: Request): string | null {
  return readRequestCookie(request, SLACK_LINK_STATE_COOKIE);
}

/** Runs the callback service with the production deps. */
export async function completeSlackLinkForRequest(
  request: Request,
  input: {
    readonly user: CurrentAccountUser | null;
    readonly session: SlackLinkSession | null;
  },
): Promise<SlackLinkCallbackResult> {
  const user = input.user;
  return completeSlackLink(
    {
      params: new URL(request.url).searchParams,
      stateCookie: readSlackLinkStateCookie(request),
      session: input.session,
    },
    {
      // One table set per request (CAN-9008): the attempt it finds is the
      // one it consumes, by that set's id.
      store: slackLinkStoreFor(await readSlackTableMode()),
      oidc: defaultSlackOidcDeps(),
      config: readSlackLinkConfig,
      gateEnabled: async () =>
        user === null ? false : isSlackMentionsEnabledFor(user),
      forwardedTeamIds: () => readSlackForwardedTeamIds(),
      identityFor: linkIdentityFor,
      catalog: MCP_POLICY_CATALOG,
    },
  );
}

/**
 * Where a callback with no attempt returns: the configured canonical origin
 * of the brand the request host maps to (the default brand on a host that
 * maps to none, such as the split backend host). Never a value taken from
 * the request itself. `null` when nothing is configured.
 */
export function fallbackSlackLinkFrontendOrigin(
  request: Request,
): string | null {
  const brand =
    resolveBrandFromHost(getRawRequestHostFromHeaders(request)) ??
    getDefaultBrand();
  const fromBrand = isAgentConnectionBrand(brand.id)
    ? canonicalOriginFor(brand.id)
    : null;
  if (fromBrand !== null) return fromBrand;
  const fallback = getDefaultBrand().id;
  return isAgentConnectionBrand(fallback) ? canonicalOriginFor(fallback) : null;
}

/** The 303 back to Integrations with `?slack=<outcome>`. */
export function slackLinkCallbackResponse(
  result: SlackLinkCallbackResult,
  fallbackOrigin: string | null,
): Response {
  const origin = result.frontendOrigin ?? fallbackOrigin;
  const query = new URLSearchParams({ slack: result.outcome }).toString();
  const location =
    origin === null
      ? `${SLACK_LINK_RETURN_PATH}?${query}`
      : `${new URL(SLACK_LINK_RETURN_PATH, origin).toString()}?${query}`;
  const headers = new Headers({
    Location: location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  if (result.clearCookie !== null) {
    headers.append(
      'set-cookie',
      clearSlackLinkStateCookie(
        result.clearCookie.path,
        result.clearCookie.secure,
      ),
    );
  }
  return new Response(null, { status: 303, headers });
}
