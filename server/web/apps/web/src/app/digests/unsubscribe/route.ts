import type { NextRequest } from 'next/server';
import { resolveBrandFromHost } from '@/lib/brand';
import { COOKIE_PREFERENCES_HREF } from '@/lib/cookie-consent/config';
import { isIntegrationAllowed } from '@/lib/cookie-consent/preferences';
import { readRequestCookiePreferences } from '@/lib/cookie-consent/request-cookie';
import { disableDigestCadence } from '@/lib/digests/preferences-service';
import { verifyDigestUnsubscribeToken } from '@/lib/digests/unsubscribe-token';
import { marketingTagsServer } from '@/hosted/registry';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { publicRoute } from '@/lib/observability/api-route';
import { prisma } from '@/lib/prisma';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { canEditOrg } from '@/lib/teams/team-permissions';

const UNSUBSCRIBE_PATH = '/digests/unsubscribe';

/**
 * These responses are standalone HTML documents rendered by a route handler, so
 * the React root layout — and with it the consent banner — never runs here.
 * A recipient who lands on one still needs a way back to their choices, so the
 * footer links to the privacy page's preferences anchor.
 *
 * The link is deliberately token-free: unsubscribe tokens are bearer
 * credentials for a whole organization's digest cadence, and carrying one into
 * a `Referer` header or a shared link would leak it.
 */
const COOKIE_PREFERENCES_FOOTER = `<p style="margin-top: 2rem; font-size: 0.875rem;"><a href="${COOKIE_PREFERENCES_HREF}" rel="noreferrer">Cookie preferences</a></p>`;

function htmlAttributeEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

async function marketingTagsHead(request: NextRequest): Promise<string> {
  const brand = resolveBrandFromHost(request.headers.get('host'));
  if (!brand || !hasMarketingSurface(brand)) return '';

  // Same registry and parser the React surfaces use, so a standalone document
  // cannot become the one place GTM loads without consent.
  if (
    !isIntegrationAllowed(
      'gtm',
      readRequestCookiePreferences(brand.id, request.cookies),
    )
  ) {
    return '';
  }

  const bootstrap = await marketingTagsServer.standaloneBootstrap({
    brandId: brand.id,
    cookieStore: request.cookies,
    pagePath: UNSUBSCRIBE_PATH,
  });
  if (bootstrap === null) return '';

  const nonce = request.headers.get('x-nonce');
  const nonceAttribute = nonce ? ` nonce="${htmlAttributeEscape(nonce)}"` : '';
  return `<script id="marketing-tags-gtm-bootstrap"${nonceAttribute}>${bootstrap}</script>`;
}

/**
 * Whether the caller may turn this organization's digest cadence off.
 *
 * Fails closed on every ambiguity: no session, no membership, a soft-deleted
 * org, or a role below ADMIN. The three-way result exists so the caller can
 * answer 401 vs 403 accurately rather than collapsing both into one status.
 */
async function authorizeOrgDigestEdit(
  request: NextRequest,
  orgExternalId: string,
): Promise<'authorized' | 'unauthenticated' | 'forbidden'> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return 'unauthenticated';
  const membership = await prisma.organizationUser.findFirst({
    where: {
      userId: auth.user.id,
      organization: { externalId: orgExternalId, deletedAt: null },
    },
    select: { role: true },
  });
  return membership !== null && canEditOrg(membership.role)
    ? 'authorized'
    : 'forbidden';
}

/**
 * `GET` must never mutate preference state.
 *
 * Corporate mail security gateways, link scanners, and client prefetchers issue
 * GETs against every URL in an email body, so a mutating GET silently
 * unsubscribes users who never clicked. `GET` therefore renders a confirmation
 * page and `POST` performs the change.
 *
 * `POST` is also shaped for RFC 8058 one-click — a bare POST with the token in
 * the query string returns 204 rather than HTML, which is what a mail client's
 * own unsubscribe affordance expects. Emitting the paired
 * `List-Unsubscribe` / `List-Unsubscribe-Post` headers is NOT done yet: the
 * transactional pipeline has no per-message header channel, so it needs a field
 * on the versioned `EMAIL_SEND_REQUESTED` payload (regenerating the Avro schema
 * and digest) plus provider plumbing. This endpoint is the half that has to
 * exist first; until the headers ship, only the confirmation-form path is
 * reachable in practice.
 *
 * Human clicks arrive as a form submission (`?confirm=1`) and are redirected to
 * the settings page instead.
 *
 * ORGANIZATION tokens additionally require an authenticated admin session.
 *
 * The token is minted per DIGEST, not per recipient — the transactional
 * pipeline renders one body for all recipients — so every OWNER/ADMIN of an org
 * receives the same one, and redeeming it turns the cadence off for the entire
 * organization. As a bare bearer credential that means a forwarded message, a
 * shared inbox, a mail archive, or an admin demoted inside the 90-day TTL could
 * silence the org's digests for everyone, with no attribution. The `exp` bounds
 * that window but does not change the scope.
 *
 * So the org branch keeps the token as proof of *which* preference is being
 * changed, and requires a live `canEditOrg` session as proof of *authority* to
 * change it. Nothing regresses today: `List-Unsubscribe` headers are not
 * emitted yet, so no mail-client one-click path exists to break, and the
 * signed-out case gets a sign-in prompt rather than a dead end.
 *
 * The USER branch is unchanged — there the token's scope and the recipient are
 * the same person, which is exactly what a one-click unsubscribe should be.
 */

/**
 * An HTML response that still carries an honest status code.
 *
 * The body is HTML because a human clicking a link in an email should not be
 * shown raw JSON — but the status must stay truthful. A refused authorization
 * answered with 200 would be read as success by anything that keys on status:
 * an RFC 8058 one-click client would suppress its own unsubscribe affordance
 * while nothing changed, and authz failures would be invisible to alerting.
 */
function page(
  status: number,
  title: string,
  body: string,
  head = '',
): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${title}</title>
    ${head}
  </head>
  <body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem;">
    ${body}
    ${COOKIE_PREFERENCES_FOOTER}
  </body>
</html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
      },
    },
  );
}

function confirmationPage(token: string, head: string): string {
  // The token is echoed into a hidden input; escape it so a crafted token
  // cannot break out of the attribute. (It is HMAC-verified below, but this
  // response is rendered before any of that matters for an invalid token.)
  const safeToken = token
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>Unsubscribe from work digests</title>
    ${head}
  </head>
  <body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem;">
    <h1 style="font-size: 1.25rem;">Stop sending this digest?</h1>
    <p>You will no longer receive work digests at this cadence. You can turn them back on any time in your notification settings.</p>
    <p style="color: #555;">If this digest belongs to an organization, turning it off applies to every admin, and you will be asked to sign in first.</p>
    <form method="post" action="?confirm=1">
      <input type="hidden" name="token" value="${safeToken}" />
      <button type="submit" style="padding: 0.6rem 1.1rem; font-size: 1rem; cursor: pointer;">
        Unsubscribe
      </button>
    </form>
    ${COOKIE_PREFERENCES_FOOTER}
  </body>
</html>`;
}

async function showUnsubscribePage(request: NextRequest): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token');
  if (!token) return jsonError(400, 'Missing unsubscribe token');
  // Deliberately not verified here: this response performs no state change, and
  // rendering the same page for any token avoids turning the endpoint into a
  // signature oracle. POST verifies before mutating.
  return new Response(
    confirmationPage(token, await marketingTagsHead(request)),
    {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
      },
    },
  );
}

async function unsubscribe(request: NextRequest): Promise<Response> {
  // One-click (RFC 8058) posts an empty/`List-Unsubscribe=One-Click` body with
  // the token in the query string; the confirmation form posts it as a field.
  const url = new URL(request.url);
  let token = url.searchParams.get('token');
  if (!token) {
    const contentType = request.headers.get('content-type') ?? '';
    if (
      contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data')
    ) {
      // Malformed or truncated multipart bodies make `formData()` throw, and an
      // unhandled throw here is a 500 for what is a bad request — from an
      // endpoint whose callers are mail clients and security scanners that
      // routinely send half-formed posts.
      try {
        const form = await request.formData();
        const field = form.get('token');
        if (typeof field === 'string') token = field;
      } catch {
        return jsonError(400, 'Malformed unsubscribe request body');
      }
    }
  }
  if (!token) return jsonError(400, 'Missing unsubscribe token');
  const payload = verifyDigestUnsubscribeToken(token);
  if (!payload) return jsonError(400, 'Invalid unsubscribe token');

  // Org-wide change: the token says WHICH preference, the session says WHO may
  // change it. See the header comment.
  if (payload.subjectType === 'ORGANIZATION') {
    const authorization = await authorizeOrgDigestEdit(
      request,
      payload.subjectExternalId,
    );
    if (authorization !== 'authorized') {
      // 401 when there is no session to check, 403 when there is one and it
      // simply may not do this. Both still render HTML, because the caller is
      // a human who clicked a link in an email — but the status stays honest so
      // a one-click client cannot read the refusal as success and alerting can
      // see it.
      return page(
        authorization === 'unauthenticated' ? 401 : 403,
        'Sign in to change this digest',
        `<h1 style="font-size: 1.25rem;">This unsubscribes the whole organization</h1>
    <p>Work digests for an organization are a shared setting, so turning this cadence off stops the digest for every admin — not just for you.</p>
    <p>Sign in as an organization admin to make that change from your <a href="/account/notifications">notification settings</a>.</p>`,
        await marketingTagsHead(request),
      );
    }
  }

  await disableDigestCadence(payload);

  // A mail client's one-click request wants a bare success, not a redirect to
  // an HTML page it will never render.
  if (!url.searchParams.has('confirm')) {
    return new Response(null, { status: 204 });
  }
  // Resolved from forwarded headers, never from `request.url`: the standalone
  // server binds 0.0.0.0:3000, so `request.url`'s authority is the in-cluster
  // address and the user would be redirected to a host they cannot reach.
  return Response.redirect(
    new URL(
      '/account/notifications?digestUnsubscribed=1',
      getRequestOriginFromHeaders(request),
    ),
    303,
  );
}

export const GET = publicRoute('digests/unsubscribe', showUnsubscribePage);
export const POST = publicRoute('digests/unsubscribe', unsubscribe);
