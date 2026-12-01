import type { NextRequest } from 'next/server';
import { COOKIE_PREFERENCES_HREF } from '@/lib/cookie-consent/config';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { redeemSharedItemUnsubscribe } from '@/lib/shared-item-updates/subscription-service';
import {
  verifySharedItemUnsubscribeToken,
  type SharedItemUnsubscribeScope,
} from '@/lib/shared-item-updates/unsubscribe-token';

/**
 * Unsubscribe links in shared item update emails, mirroring
 * `app/digests/unsubscribe/route.ts`.
 *
 * `GET` never mutates and never verifies. Mail security gateways and link
 * scanners fetch every URL in an email, so a mutating GET would unsubscribe
 * people who never clicked, and verifying would make the endpoint a signature
 * oracle. Because the token is not verified, the page cannot know which item
 * it names, so the copy never names one. The token appears only in the form's
 * hidden field.
 *
 * `POST` verifies and applies. A bare POST (RFC 8058 one-click shape, token in
 * the query string) answers 204. A form submission (`?confirm=1`) redirects to
 * the notification settings with the scope that was applied. An invalid or
 * expired token is 400 for a bare POST and a plain expired-link page for a
 * form. A token whose subscription no longer exists succeeds.
 *
 * `List-Unsubscribe` headers are not emitted: the transactional pipeline has
 * no per-message header channel yet (see the digest route).
 *
 * The token is minted per recipient and names one user, so this needs no
 * session. Its path is in the anonymous allowlist (`lib/routes/public-routes.ts`)
 * and the capability URL list (`lib/sensitive-url.ts`).
 */

const SETTINGS_PATH = '/account/notifications';

const COOKIE_PREFERENCES_FOOTER = `<p style="margin-top: 2rem; font-size: 0.875rem;"><a href="${COOKIE_PREFERENCES_HREF}" rel="noreferrer">Cookie preferences</a></p>`;

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
} as const;

function htmlAttributeEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/** A standalone HTML document that still carries an honest status code. */
function page(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${title}</title>
  </head>
  <body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem;">
    ${body}
    ${COOKIE_PREFERENCES_FOOTER}
  </body>
</html>`,
    { status, headers: HTML_HEADERS },
  );
}

const BUTTON_STYLE =
  'padding: 0.6rem 1.1rem; font-size: 1rem; cursor: pointer; margin: 0 0.5rem 0.5rem 0;';

function confirmationBody(token: string): string {
  return `<h1 style="font-size: 1.25rem;">Stop update emails?</h1>
    <p>Choose whether to stop emails about this one item or about everything you've installed. You can turn update emails back on any time in your notification settings.</p>
    <form method="post" action="?confirm=1">
      <input type="hidden" name="token" value="${htmlAttributeEscape(token)}" />
      <button type="submit" name="scope" value="item" style="${BUTTON_STYLE}">Stop emails about this item</button>
      <button type="submit" name="scope" value="all" style="${BUTTON_STYLE}">Stop all update emails</button>
    </form>`;
}

const EXPIRED_BODY = `<h1 style="font-size: 1.25rem;">This link has expired</h1>
    <p>You can still turn off update emails from your <a href="${SETTINGS_PATH}">notification settings</a>.</p>`;

async function showUnsubscribePage(request: NextRequest): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token');
  if (!token) return jsonError(400, 'Missing unsubscribe token');
  // Deliberately not verified: see the header comment.
  return page(200, 'Stop update emails', confirmationBody(token));
}

function parseScope(value: unknown): SharedItemUnsubscribeScope | undefined {
  return value === 'item' || value === 'all' ? value : undefined;
}

async function unsubscribe(request: NextRequest): Promise<Response> {
  const url = new URL(request.url);
  const confirmed = url.searchParams.has('confirm');
  let token = url.searchParams.get('token');
  let requested: SharedItemUnsubscribeScope | undefined;
  const contentType = request.headers.get('content-type') ?? '';
  if (
    contentType.includes('application/x-www-form-urlencoded') ||
    contentType.includes('multipart/form-data')
  ) {
    // Mail clients and scanners send half-formed posts. A body `formData()`
    // cannot read is a bad request, not a 500.
    try {
      const form = await request.formData();
      const field = form.get('token');
      if (!token && typeof field === 'string') token = field;
      requested = parseScope(form.get('scope'));
    } catch {
      return jsonError(400, 'Malformed unsubscribe request body');
    }
  }
  if (!token) return jsonError(400, 'Missing unsubscribe token');

  const payload = verifySharedItemUnsubscribeToken(token);
  if (!payload) {
    return confirmed
      ? page(400, 'This link has expired', EXPIRED_BODY)
      : jsonError(400, 'Invalid unsubscribe token');
  }

  const applied = await redeemSharedItemUnsubscribe(payload, requested);

  // A mail client's one-click request wants a bare success.
  if (!confirmed) return new Response(null, { status: 204 });
  // Resolved from forwarded headers, never `request.url`, whose authority is
  // the in-cluster bind address.
  return Response.redirect(
    new URL(
      `${SETTINGS_PATH}?installUpdatesUnsubscribed=${applied}`,
      getRequestOriginFromHeaders(request),
    ),
    303,
  );
}

export const GET = publicRoute(
  'installed-updates/unsubscribe',
  showUnsubscribePage,
);
export const POST = publicRoute('installed-updates/unsubscribe', unsubscribe);
