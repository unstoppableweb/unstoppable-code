import 'server-only';
import { cache } from 'react';
import {
  loadCatalogPluginDetail,
  loadPluginShareCatalogDetail,
} from './catalog-plugin-detail';
import type { CatalogPluginDetailModel } from './catalog-plugin-detail-model';
import type { CuratedPluginEntry } from '@canopy/protocol/plugin-catalog';
import { SHARED_BOT_READER_VERSION } from '@canopy/protocol/bots';
import { headers } from 'next/headers';
import { isUuid } from '@/lib/uuid';
import type { RemoteControlPluginsPrincipal } from '@/app/(protected)/portal/plugins/plugins-access';
import { parseSharedResourceIdParam } from '@/components/remote-control/plugins/shared-detail-params';
import { getMarketplaceSkillShare } from '@/lib/plugin-marketplaces/marketplace-skills';
import {
  getPublicSkillShare,
  getSharedSkill,
} from '@/lib/skills/skill-service';
import {
  getPublicPipelineShare,
  getPipelineDetail,
} from '@/lib/pipelines/pipeline-service';
import {
  getPublicPluginShare,
  getSharedPluginDetail,
} from '@/lib/plugins/shared-plugin-service';
import {
  getPublicCollectionShare,
  getSharedCollection,
} from '@/lib/collections/collection-service';
import {
  getPublicAgentDetail,
  getSharedAgent,
} from '@/lib/agents/agent-service';
import {
  getPublicAutomationDetail,
  getSharedAutomation,
} from '@/lib/automations/automation-service';
import {
  getPublicWorkspaceTemplateShare,
  getReadableWorkspaceTemplateShare,
} from '@/lib/workspace-templates/workspace-template-service';
import {
  getPublicBotShare,
  getSharedBot,
  isBotSharedWithMembers,
} from '@/lib/bots/bot-service';
import { getActiveCuratedPluginManifest } from '@/lib/curated-plugins/catalog-service';
import { getSystemMarketplacePlugin } from '@/lib/plugin-marketplaces/marketplace-catalog';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import {
  marketplaceLoginPath,
  marketplaceSharePath,
  type MarketplaceShareKind,
} from './marketplace-params';

/** Public data only. No session enrichment, scoped reads, or VIEWED side effects. */
async function readPublicDetail(
  kind: MarketplaceShareKind,
  rawId: string,
  brand: string,
) {
  const id = parseSharedResourceIdParam(rawId);
  if (id === null || !isUuid(id)) return null;
  switch (kind) {
    case 'skill': {
      // Await the publisher read before falling back to the community snapshot.
      const data =
        (await getMarketplaceSkillShare(brand, id)) ??
        (await getPublicSkillShare(id));
      return data ? { kind, data, itemId: id } : null;
    }
    case 'pipeline': {
      const data = await getPublicPipelineShare(id);
      return data ? { kind, data, itemId: id } : null;
    }
    case 'plugin': {
      const data = await getPublicPluginShare(id);
      if (!data) return null;
      // Public share authorization precedes catalog lookup. The scoped branch
      // below never calls enrichment; its original reference is preserved.
      const catalogDetail = await loadPluginShareCatalogDetail(brand, data.ref);
      return { kind, data, itemId: id, catalogDetail };
    }
    case 'collection': {
      const data = await getPublicCollectionShare(id);
      return data ? { kind, data, itemId: id } : null;
    }
    // Public detail resolves item IDs and legacy snapshot IDs without changing snapshot identity.
    case 'agent': {
      const detail = await getPublicAgentDetail(id);
      return detail
        ? { kind, data: detail.snapshot, itemId: detail.itemId }
        : null;
    }
    case 'automation': {
      const detail = await getPublicAutomationDetail(id);
      return detail
        ? { kind, data: detail.snapshot, itemId: detail.itemId }
        : null;
    }
    case 'blueprint': {
      const data = await getPublicWorkspaceTemplateShare(id);
      return data ? { kind, data, itemId: id } : null;
    }
    // Rule T (CAN-9780): found only by its link id, which is also its page's
    // canonical id; `data.externalId` (the Bot's id) keys the counters.
    case 'bot': {
      // The page renders here, in this build, so it reads every glyph.
      const data = await getPublicBotShare(id, SHARED_BOT_READER_VERSION);
      return data ? { kind, data, itemId: id.toLowerCase() } : null;
    }
  }
}

/** Explicit request-local cache; useful to non-React server callers as well. */
export function createPublicMarketplaceDetailLoader() {
  const reads = new Map<string, ReturnType<typeof readPublicDetail>>();
  return (kind: MarketplaceShareKind, id: string, brand: string) => {
    const key = JSON.stringify([kind, id.toLowerCase(), brand]);
    let pending = reads.get(key);
    if (!pending) {
      pending = readPublicDetail(kind, id, brand);
      reads.set(key, pending);
      void pending.catch(() => {
        reads.delete(key);
      });
    }
    return pending;
  };
}

const requestPublicLoader = cache(createPublicMarketplaceDetailLoader);

/** Metadata and page callers share primitive keys in the same React request. */
export function loadPublicMarketplaceDetail(
  kind: MarketplaceShareKind,
  id: string,
  brand: string,
) {
  return requestPublicLoader()(kind, id, brand);
}

/**
 * Resolves public snapshots before any account lookup. Missing public metadata
 * must remain noindex: metadata calls only loadPublicMarketplaceDetail above.
 */
export async function resolveMarketplaceShare(
  kind: MarketplaceShareKind,
  rawId: string,
  brand: string,
  principal: RemoteControlPluginsPrincipal,
) {
  const id = parseSharedResourceIdParam(rawId);
  if (!id || !isUuid(id)) return { source: 'not-found' as const };
  const publicDetail = await loadPublicMarketplaceDetail(kind, id, brand);
  if (publicDetail) {
    // Viewer facts stay outside the public loader and its cached payload.
    const management = await readPublicShareManagement(
      publicDetail,
      publicDetail.itemId,
      principal,
    );
    return { source: 'public' as const, ...publicDetail, management };
  }
  if (principal.kind === 'guest' || !principal.remoteControlEntitled) {
    // A Bot link is the Bot's id for every audience. Only a live team or
    // organization Bot asks a guest to sign in or an unentitled account to
    // connect; a revoked public share, a private Bot or an unknown id is not
    // found for everyone (CAN-9526). Other share kinds keep their order.
    if (kind === 'bot' && !(await isBotSharedWithMembers(id)))
      return { source: 'not-found' as const };
    if (principal.kind === 'guest')
      return {
        source: 'sign-in' as const,
        location: marketplaceLoginPath(marketplaceSharePath(kind, id)),
      };
    return { source: 'unentitled' as const };
  }
  if (kind === 'bot') {
    // A member Bot is read only behind this request's own protected-route
    // gate (session, account status, two-factor), the one the layout runs:
    // Next.js reuses the layout on a client navigation without running it
    // again (CAN-9526). It redirects as the layout would.
    const requestHeaders = await headers();
    await requireProtectedRouteUser({
      requestHeaders,
      currentPath:
        requestHeaders.get('x-canopy-pathname') ??
        marketplaceSharePath(kind, id),
    });
  }
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user || user.isAnonymous || user.email !== principal.user.email)
    return { source: 'not-found' as const };
  try {
    const detail = await (async () => {
      switch (kind) {
        case 'skill':
          return { kind, data: await getSharedSkill(user, id) };
        case 'pipeline':
          return { kind, data: await getPipelineDetail(user, id) };
        case 'plugin':
          return { kind, data: await getSharedPluginDetail(user, id) };
        case 'collection':
          return { kind, data: await getSharedCollection(user, id) };
        case 'agent':
          return { kind, data: await getSharedAgent(user, id) };
        case 'automation':
          return { kind, data: await getSharedAutomation(user, id) };
        case 'blueprint': {
          const data = await getReadableWorkspaceTemplateShare(user, id);
          return data ? { kind, data } : null;
        }
        // Team and organization Bots (CAN-9526): not behind a rollout flag.
        case 'bot':
          return {
            kind,
            data: await getSharedBot(user, id, SHARED_BOT_READER_VERSION),
          };
      }
    })();
    if (
      !detail ||
      ('shareScope' in detail.data && detail.data.shareScope === 'private')
    )
      return { source: 'not-found' as const };
    return { source: 'scoped' as const, ...detail };
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      (error.status === 403 || error.status === 404)
    )
      return { source: 'not-found' as const };
    throw error;
  }
}

/** Member-scoped facts and canonical account identifiers, never part of public caches. */
export type PublicMarketplaceShareManagement =
  | { kind: 'skill'; data: Awaited<ReturnType<typeof getSharedSkill>> }
  | {
      kind: 'collection';
      data: Awaited<ReturnType<typeof getSharedCollection>>;
    }
  | { kind: 'plugin'; data: Awaited<ReturnType<typeof getSharedPluginDetail>> }
  | { kind: 'agent'; data: Awaited<ReturnType<typeof getSharedAgent>> }
  | { kind: 'pipeline'; data: Awaited<ReturnType<typeof getPipelineDetail>> }
  | {
      kind: 'automation';
      data: Awaited<ReturnType<typeof getSharedAutomation>>;
    };

async function readPublicShareManagement(
  detail: NonNullable<Awaited<ReturnType<typeof readPublicDetail>>>,
  id: string,
  principal: RemoteControlPluginsPrincipal,
): Promise<PublicMarketplaceShareManagement | null> {
  if (principal.kind !== 'account' || !principal.remoteControlEntitled)
    return null;
  if (detail.kind === 'skill' && 'publisher' in detail.data) return null;
  if (
    ![
      'skill',
      'collection',
      'plugin',
      'agent',
      'pipeline',
      'automation',
    ].includes(detail.kind)
  )
    return null;
  try {
    const user = await getCanopyApiUserForWebSession(await headers());
    if (!user || user.isAnonymous || user.email !== principal.user.email)
      return null;
    switch (detail.kind) {
      case 'skill':
        return { kind: detail.kind, data: await getSharedSkill(user, id) };
      case 'collection':
        return { kind: detail.kind, data: await getSharedCollection(user, id) };
      case 'plugin':
        return {
          kind: detail.kind,
          data: await getSharedPluginDetail(user, id),
        };
      case 'agent':
        return {
          kind: detail.kind,
          data: await getSharedAgent(user, id),
        };
      case 'pipeline':
        return { kind: detail.kind, data: await getPipelineDetail(user, id) };
      case 'automation':
        return { kind: detail.kind, data: await getSharedAutomation(user, id) };
      default:
        return null;
    }
  } catch {
    // Management enrichment cannot revoke otherwise authorized public access.
    return null;
  }
}

async function loadPublicCuratedPlugin(
  brand: string,
  pluginKey: string,
): Promise<{ source: 'curated'; manifest: CuratedPluginEntry } | null> {
  const manifest = await getActiveCuratedPluginManifest(brand, pluginKey);
  return manifest ? { source: 'curated', manifest } : null;
}

/** Public fallback is independent of a paired desktop or account entitlement. */
export async function loadPublicMarketplacePlugin(
  brand: string,
  marketplaceId: string,
  pluginKey: string,
) {
  // Next supplies already-decoded segments. Do not decode a second time.
  if (marketplaceId === 'curated/cloud') {
    return loadPublicCuratedPlugin(brand, pluginKey);
  }
  const plugin = await getSystemMarketplacePlugin(
    brand,
    marketplaceId,
    pluginKey,
  );
  return plugin ? { source: 'system' as const, plugin } : null;
}

/** Rich public catalog data. Read failures propagate; only catalog misses are null. */
export async function loadPublicMarketplacePluginDetail(
  brand: string,
  marketplaceId: string,
  pluginKey: string,
): Promise<
  | { source: 'curated'; manifest: CuratedPluginEntry }
  | { source: 'catalog'; detail: CatalogPluginDetailModel }
  | null
> {
  if (marketplaceId === 'curated/cloud') {
    return loadPublicCuratedPlugin(brand, pluginKey);
  }
  const detail = await loadCatalogPluginDetail(brand, marketplaceId, pluginKey);
  return detail ? { source: 'catalog', detail } : null;
}
