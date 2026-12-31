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
    <p style="color: #555;">If this digest belongs to an organization, turning it off applies to every admin, and you will be asked to log in first.</p>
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
  const url = new URL(request.url);
  let token = url.searchParams.get('token');
  if (!token) {
    const contentType = request.headers.get('content-type') ?? '';
    if (
      contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data')
    ) {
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

  if (payload.subjectType === 'ORGANIZATION') {
    const authorization = await authorizeOrgDigestEdit(
      request,
      payload.subjectExternalId,
    );
    if (authorization !== 'authorized') {
      return page(
        authorization === 'unauthenticated' ? 401 : 403,
        'Log in to change this digest',
        `<h1 style="font-size: 1.25rem;">This unsubscribes the whole organization</h1>
    <p>Work digests for an organization are a shared setting, so turning this cadence off stops the digest for every admin — not just for you.</p>
    <p>Log in as an organization admin to make that change from your <a href="/account/notifications">notification settings</a>.</p>`,
        await marketingTagsHead(request),
      );
    }
  }

  await disableDigestCadence(payload);

  if (!url.searchParams.has('confirm')) {
    return new Response(null, { status: 204 });
  }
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
