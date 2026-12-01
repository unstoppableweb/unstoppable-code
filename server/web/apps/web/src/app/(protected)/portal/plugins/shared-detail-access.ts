import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { shouldRecordHumanView } from '@/lib/analytics/view-request-filter';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { resolveMarketplaceShare } from '@/lib/marketplace/marketplace-detail';
import { buildMarketplaceShareMetadata } from '@/lib/marketplace/marketplace-metadata';
import type { MarketplaceShareKind } from '@/lib/marketplace/marketplace-params';
import { getRequestOrigin } from '@/lib/request-origin';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { parseSharedResourceIdParam } from '@/components/remote-control/plugins/shared-detail-params';
import {
  resolvePortalPluginsPrincipal,
  type RemoteControlPluginsPrincipal,
} from './plugins-access';

type MarketplaceShareResolution = Awaited<
  ReturnType<typeof resolveMarketplaceShare>
>;

/** A share the page can render: a public snapshot, a member's read, or the plan prompt. */
export type RenderablePortalShare = Exclude<
  MarketplaceShareResolution,
  { source: 'not-found' } | { source: 'sign-in' }
>;

export interface PortalShareContext {
  resolved: RenderablePortalShare;
  /** The validated, lower-cased id the route was opened with. */
  id: string;
  principal: RemoteControlPluginsPrincipal;
  brand: Awaited<ReturnType<typeof getBrandForCurrentRequest>>;
  requestHeaders: Headers;
  /** False on mobile browsers, which have no share handler. */
  showDesktopCta: boolean;
}

/**
 * Resolves a Marketplace share detail route for any principal (CAN-2989).
 *
 * The public snapshot is tried first, for everyone. Without one, a guest is
 * sent to sign in with this item as the return path, and an account falls
 * through to its own member-scoped read; a share that account cannot read is
 * the same 404 as one that does not exist. An invalid id reads nothing.
 */
export async function resolvePortalShare(
  kind: MarketplaceShareKind,
  rawId: string,
): Promise<PortalShareContext> {
  const id = parseSharedResourceIdParam(rawId);
  if (id === null) notFound();
  const [principal, brand, requestHeaders] = await Promise.all([
    resolvePortalPluginsPrincipal(),
    getBrandForCurrentRequest(),
    headers(),
  ]);
  const resolved = await resolveMarketplaceShare(kind, id, brand.id, principal);
  if (resolved.source === 'not-found') notFound();
  if (resolved.source === 'sign-in') redirect(resolved.location);
  return {
    resolved,
    id,
    principal,
    brand,
    requestHeaders,
    showDesktopCta: !isMobileUserAgent(requestHeaders.get('user-agent')),
  };
}

/**
 * The account behind an account principal, for account-only extras on a
 * public detail (saved-copy state, the view's actor). A guest has none.
 */
export async function portalShareViewer(
  context: Pick<PortalShareContext, 'principal' | 'requestHeaders'>,
): Promise<CurrentCanopyApiUser | null> {
  if (context.principal.kind !== 'account') return null;
  try {
    const viewer = await getCanopyApiUserForWebSession(context.requestHeaders);
    return viewer &&
      !viewer.isAnonymous &&
      viewer.email === context.principal.user.email
      ? viewer
      : null;
  } catch {
    // Saved-copy and attribution enrichment must not block a public snapshot.
    return null;
  }
}

/**
 * Records one human view of a share detail. Called from the page render only,
 * never from metadata or a cached loader, so a view is counted once; router
 * prefetches and crawler fetches are filtered out.
 */
export function recordPortalShareView(
  context: Pick<PortalShareContext, 'requestHeaders'>,
  event: {
    entityType: Parameters<typeof recordShareEvent>[0]['entityType'];
    audience: Parameters<typeof recordShareEvent>[0]['audience'];
    entityExternalId: string;
    actorUserId: number | null;
  },
): void {
  if (!shouldRecordHumanView(context.requestHeaders)) return;
  void recordShareEvent({ ...event, eventType: 'VIEWED', surface: 'WEB' });
}

/**
 * Metadata for a share detail route: public data only. A share with no
 * public snapshot stays noindex and discloses nothing member-scoped; this
 * never resolves a session and never redirects.
 */
export async function portalShareMetadata(
  kind: MarketplaceShareKind,
  rawId: string,
): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildMarketplaceShareMetadata({ brand, origin }, kind, rawId);
}
