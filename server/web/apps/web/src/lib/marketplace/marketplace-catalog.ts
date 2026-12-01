import 'server-only';
import type { RemoteControlRelatedCatalog } from './catalog-contract';
import type { RemoteControlPluginsPrincipal } from '@/app/(protected)/portal/plugins/plugins-access';
import { listActiveCuratedPlugins } from '@/lib/curated-plugins/catalog-service';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import { listCuratedAutomations } from '@/lib/curated-automations/catalog-service';
import { listCuratedPipelines } from '@/lib/curated-pipelines/catalog-service';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import { listSystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getRecommendationProfile } from '@/lib/account/onboarding-profile-service';
import {
  listSavedPublicShares,
  listSavedPublicShareIds,
} from '@/lib/saved-public-shares';
import {
  listPublicShareDirectory,
  getPublicShareAvailability,
  listPublicCollectionShareDirectory,
  PUBLIC_SHARE_CATEGORY_PAGE_SIZE,
  type PublicShareDirectoryKind,
} from '@/lib/public-share-directory';
import { loggerFor } from '@/lib/logger';
import { headers } from 'next/headers';
import { AUTOMATION_CATALOG_API_VERSION } from '@canopy/protocol/automation-catalog';
import { PIPELINE_CATALOG_API_VERSION } from '@canopy/protocol/pipeline-catalog';
import type {
  MarketplaceCatalogView,
  MarketplacePublicEntry,
} from './catalog-contract';
import {
  assertMarketplaceJson,
  mergeMarketplacePublicEntries,
} from './catalog-contract';
import {
  marketplaceSharePath,
  normalizeMarketplaceParams,
  type MarketplaceSearchParams,
  type MarketplaceTab,
} from './marketplace-params';

const logger = loggerFor('marketplace-catalog');
const TAB_KINDS: Partial<Record<MarketplaceTab, PublicShareDirectoryKind>> = {
  skills: 'skill',
  plugins: 'plugin',
  pipelines: 'pipeline',
  agents: 'agent',
  automations: 'automation',
  'project-templates': 'blueprint',
};
const EMPTY_COUNTS = {
  skill: 0,
  plugin: 0,
  pipeline: 0,
  agent: 0,
  blueprint: 0,
  automation: 0,
  collection: 0,
};

function isAuthorizationFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error.status === 401 || error.status === 403)
  );
}

function itemId(item: MarketplacePublicEntry): string {
  return (
    item.externalId ?? item.sharePath.slice(item.sharePath.lastIndexOf('/') + 1)
  );
}

function canonicalEntry(item: MarketplacePublicEntry): MarketplacePublicEntry {
  return { ...item, sharePath: marketplaceSharePath(item.kind, itemId(item)) };
}

/**
 * The plugin catalogs a Marketplace detail page's Related section lists.
 * Read once by the plugins layout; a failed lane is reported, not thrown.
 */
export async function loadRemoteControlRelatedCatalog(
  brandExternalId: string,
  viewerId: string | null,
): Promise<RemoteControlRelatedCatalog> {
  const [systemMarketplaces, curatedPlugins] = await Promise.allSettled([
    listSystemMarketplaceCatalog(brandExternalId),
    isCuratedPluginCatalogEnabled().then((enabled) =>
      enabled ? listActiveCuratedPlugins(brandExternalId) : [],
    ),
  ]);
  const failed = [systemMarketplaces, curatedPlugins].some(
    (lane) => lane.status === 'rejected',
  );
  if (failed)
    logger.warn('Marketplace related catalog lane unavailable', {
      lanes: [systemMarketplaces, curatedPlugins].map((lane) => lane.status),
    });
  return {
    systemMarketplaces:
      systemMarketplaces.status === 'fulfilled' ? systemMarketplaces.value : [],
    curatedPlugins:
      curatedPlugins.status === 'fulfilled' ? curatedPlugins.value : [],
    failed,
    viewerId,
  };
}

/**
 * Every lane is supplied, even when empty: consumers must use these server
 * seeds for guests instead of falling back to account/catalog HTTP requests.
 * This loader does not cache account enrichment across requests or users.
 */
export async function loadMarketplaceCatalog(
  principal: RemoteControlPluginsPrincipal,
  brandExternalId: string,
  tab = 'marketplace',
  params: MarketplaceSearchParams = {},
): Promise<MarketplaceCatalogView> {
  const normalized = normalizeMarketplaceParams(tab, params);
  if (!normalized) throw new Error('Unknown marketplace tab');
  const { query, page } = normalized;
  const unavailableLanes: string[] = [];
  async function lane<T>(
    name: string,
    load: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await load();
    } catch (error) {
      if (isAuthorizationFailure(error)) throw error;
      logger.warn('Marketplace catalog lane unavailable', {
        lane: name,
        error,
      });
      unavailableLanes.push(name);
      return fallback;
    }
  }
  const search = new URLSearchParams({
    limit: '12',
    ...(query ? { q: query } : {}),
  });
  const kind = TAB_KINDS[normalized.tab];
  const account =
    principal.kind === 'account'
      ? (async () => {
          const user = await getCanopyApiUserForWebSession(await headers());
          if (
            !user ||
            user.isAnonymous ||
            user.email !== principal.user.email
          ) {
            throw Object.assign(
              new Error('Marketplace account is unavailable'),
              { status: 401 },
            );
          }
          return user;
        })()
      : Promise.resolve(null);
  const [
    directory,
    collections,
    curatedPlugins,
    curatedMcpServers,
    curatedAutomations,
    curatedPipelines,
    systemMarketplaces,
    accountUser,
    availability,
    workflowDirectories,
  ] = await Promise.all([
    normalized.tab === 'collections' ||
    normalized.tab === 'mcp' ||
    normalized.tab === 'workflows'
      ? Promise.resolve(null)
      : lane(
          'directory',
          () =>
            listPublicShareDirectory({
              brandExternalId,
              includeAgents: true,
              kind,
              page,
              query,
            }),
          null,
        ),
    normalized.tab === 'collections' || normalized.tab === 'marketplace'
      ? lane(
          'collections',
          () =>
            listPublicCollectionShareDirectory({
              page: normalized.tab === 'marketplace' ? 1 : page,
              query,
            }),
          null,
        )
      : Promise.resolve(null),
    lane(
      'curatedPlugins',
      async () => {
        if (!(await isCuratedPluginCatalogEnabled())) return [];
        const user = await account;
        const profileRoles = user
          ? (await getRecommendationProfile(user.id)).profileRoles
          : [];
        return listActiveCuratedPlugins(brandExternalId, profileRoles);
      },
      [],
    ),
    lane(
      'curatedMcpServers',
      () => listActiveCuratedServers(brandExternalId),
      [],
    ),
    lane(
      'curatedAutomations',
      () => listCuratedAutomations(brandExternalId, search),
      { version: AUTOMATION_CATALOG_API_VERSION, data: [], nextCursor: null },
    ),
    lane(
      'curatedPipelines',
      () => listCuratedPipelines(brandExternalId, search),
      { version: PIPELINE_CATALOG_API_VERSION, data: [], nextCursor: null },
    ),
    lane(
      'systemMarketplaces',
      () => listSystemMarketplaceCatalog(brandExternalId),
      [],
    ),
    account,
    lane('availability', getPublicShareAvailability, {
      agents: false,
      projectTemplates: false,
    }),
    normalized.tab === 'workflows'
      ? Promise.all([
          lane(
            'directory:pipeline',
            () =>
              listPublicShareDirectory({
                brandExternalId,
                includeAgents: true,
                kind: 'pipeline',
                page,
                query,
              }),
            null,
          ),
          lane(
            'directory:automation',
            () =>
              listPublicShareDirectory({
                brandExternalId,
                includeAgents: true,
                kind: 'automation',
                page,
                query,
              }),
            null,
          ),
        ])
      : Promise.resolve(null),
  ]);
  const [pipelineDirectory, automationDirectory] = workflowDirectories ?? [];
  const publicEntries = mergeMarketplacePublicEntries(
    [],
    [
      ...(directory?.items ?? []),
      ...(collections?.items ?? []),
      ...(pipelineDirectory?.items ?? []),
      ...(automationDirectory?.items ?? []),
    ].map(canonicalEntry),
  );
  const counts = {
    ...EMPTY_COUNTS,
    ...directory?.counts,
    collection: collections?.count ?? 0,
    ...(workflowDirectories
      ? {
          pipeline: pipelineDirectory?.counts.pipeline ?? 0,
          automation: automationDirectory?.counts.automation ?? 0,
        }
      : {}),
  };
  const workflowComplete = !!pipelineDirectory && !!automationDirectory;
  const primaryUnavailable =
    normalized.tab === 'workflows'
      ? !pipelineDirectory && !automationDirectory
      : unavailableLanes.includes(
          normalized.tab === 'collections' ? 'collections' : 'directory',
        );
  const total =
    normalized.tab === 'workflows'
      ? workflowComplete
        ? counts.pipeline + counts.automation
        : null
      : normalized.tab === 'collections'
        ? counts.collection
        : kind
          ? counts[kind]
          : null;
  const maxPage =
    total === null
      ? null
      : Math.max(
          1,
          Math.ceil(
            (normalized.tab === 'workflows'
              ? Math.max(counts.pipeline, counts.automation)
              : total) / PUBLIC_SHARE_CATEGORY_PAGE_SIZE,
          ),
        );
  let installedEntries: MarketplacePublicEntry[] = [];
  let installedIds: string[] = [];
  if (principal.kind === 'account') {
    const user = accountUser;
    // An expired/ineligible account is not a successful guest fallback.
    if (!user || user.isAnonymous || user.email !== principal.user.email) {
      throw Object.assign(new Error('Marketplace account is unavailable'), {
        status: 401,
      });
    }
    const candidates = (candidateKind: 'skill' | 'pipeline') =>
      publicEntries.filter((item) => item.kind === candidateKind).map(itemId);
    const [saved, ids] = await Promise.all([
      lane('savedShares', () => listSavedPublicShares(user.id), []),
      lane(
        'savedIds',
        () =>
          listSavedPublicShareIds(user.id, {
            skillExternalIds: candidates('skill'),
            pipelineExternalIds: candidates('pipeline'),
          }),
        {
          skillExternalIds: new Set<string>(),
          pipelineExternalIds: new Set<string>(),
        },
      ),
    ]);
    installedEntries = saved.map(canonicalEntry);
    installedIds = [...ids.skillExternalIds]
      .map((id) => `public-share:skill:${id}`)
      .concat(
        [...ids.pipelineExternalIds].map((id) => `public-share:pipeline:${id}`),
      )
      .sort();
  }
  const view: MarketplaceCatalogView = {
    principal: principal.kind,
    publicEntries,
    installedEntries,
    installedIds,
    curatedPlugins,
    curatedMcpServers,
    curatedAutomations,
    curatedPipelines,
    systemMarketplaces,
    publicAgentsAvailable: availability.agents,
    publicProjectTemplatesAvailable: availability.projectTemplates,
    paging: {
      status: primaryUnavailable ? 'unavailable' : 'available',
      page,
      query,
      counts,
      hasNextPage:
        normalized.tab === 'workflows'
          ? pipelineDirectory?.hasNextPage === true ||
            automationDirectory?.hasNextPage === true
          : normalized.tab === 'marketplace'
            ? false
            : ((normalized.tab === 'collections'
                ? collections?.hasNextPage
                : directory?.hasNextPage) ?? false),
      redirectPage:
        !primaryUnavailable && maxPage !== null && page > maxPage
          ? maxPage
          : null,
      ...(normalized.tab === 'workflows'
        ? {
            total,
            totalsComplete: workflowComplete,
            hasNextPageKnown:
              workflowComplete ||
              pipelineDirectory?.hasNextPage === true ||
              automationDirectory?.hasNextPage === true,
            workflowLanes: {
              pipeline: {
                status: pipelineDirectory
                  ? ('available' as const)
                  : ('unavailable' as const),
                count: pipelineDirectory?.counts.pipeline ?? null,
                hasNextPage: pipelineDirectory?.hasNextPage ?? null,
              },
              automation: {
                status: automationDirectory
                  ? ('available' as const)
                  : ('unavailable' as const),
                count: automationDirectory?.counts.automation ?? null,
                hasNextPage: automationDirectory?.hasNextPage ?? null,
              },
            },
          }
        : {}),
    },
    unavailableLanes: unavailableLanes.sort(),
  };
  assertMarketplaceJson(view);
  return view;
}
