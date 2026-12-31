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

export type RenderablePortalShare = Exclude<
  MarketplaceShareResolution,
  { source: 'not-found' } | { source: 'sign-in' }
>;

export interface PortalShareContext {
  resolved: RenderablePortalShare;
  id: string;
  principal: RemoteControlPluginsPrincipal;
  brand: Awaited<ReturnType<typeof getBrandForCurrentRequest>>;
  requestHeaders: Headers;
  showDesktopCta: boolean;
}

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
    return null;
  }
}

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
