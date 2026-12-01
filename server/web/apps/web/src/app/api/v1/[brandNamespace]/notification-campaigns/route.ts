import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { getPublishedCampaignConfig } from '@/lib/notification-campaigns/config-service';
import { isNotificationCampaignConfigEnabled } from '@/lib/notification-campaigns/feature-flag';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

/**
 * Campaign config for the desktop activation journey.
 *
 * Deliberately UNAUTHENTICATED, unlike its sibling v1 routes. The journey
 * targets users who just installed and have often never signed in; requiring a
 * bearer token would 401 exactly the cohort the campaigns exist for, leaving
 * them permanently on the compiled fallback. The document is brand-scoped
 * marketing copy with no user data in it and no per-user variation — role
 * branching stays client-side against local preferences — so there is nothing
 * here to authorize against.
 *
 * An empty campaign list is a real answer meaning "nothing scheduled", and is
 * distinct from a fetch failure: desktop applies the former and falls back to
 * its compiled table on the latter.
 */
export const GET = v1Route(
  '[brandNamespace]/notification-campaigns',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    // 404, NOT an empty document. `campaigns: []` is a real instruction on
    // the client -- it REPLACES the compiled table, so a campaign-less
    // document disables the whole journey. Emitting one here would mean a
    // LaunchDarkly outage, or simply nobody having authored yet, durably
    // killed every campaign on every install (and cached it). A 404 makes the
    // fetch throw, and the client keeps whatever it already had.
    //
    // An empty list stays meaningful for the one case it should: an author
    // deliberately publishing zero campaigns to turn the journey off.
    // `no-store` on both 404s, matching `[brandNamespace]/openai-pricing`'s
    // error path. A 404 is heuristically cacheable under RFC 9111, so a
    // CDN-cached flag-off response would hold clients on their fallback past
    // the flag flip -- turning the launch switch into a cache-expiry wait.
    const notFound = (error: string): Response =>
      Response.json(
        { error },
        { status: 404, headers: { 'Cache-Control': 'no-store' } },
      );

    if (!(await isNotificationCampaignConfigEnabled())) {
      return notFound('not-available');
    }

    const config = await getPublishedCampaignConfig(brand.id);
    if (config === null) {
      return notFound('not-published');
    }
    return Response.json(config, {
      headers: {
        // Matches the one existing unauthenticated v1 sibling
        // (`[brandNamespace]/openai-pricing`). Without it every desktop
        // launch costs a LaunchDarkly evaluation plus two Prisma queries.
        'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
      },
    });
  },
);
