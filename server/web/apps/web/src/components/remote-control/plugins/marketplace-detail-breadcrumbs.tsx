'use client';

import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { useCallback, type JSX } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  marketplaceEntityTypeLabel,
  type MarketplaceKindFilter,
} from '@canopy/ui-shared/lib';
import { MarketplaceBreadcrumbs } from '@/components/remote-control/plugins/marketplace-breadcrumbs';

const MARKETPLACE_PATH = '/portal/plugins/marketplace';

/**
 * Page heading above every signed-in Customize detail route. It matches the
 * sidebar row and the breadcrumb root, so the page names one place. Kept as a
 * compatibility alias of the shared section label.
 */
export const REMOTE_CONTROL_MARKETPLACE_HEADING = CUSTOMIZE_LABEL;
const MARKETPLACE_ORIGIN_PARAM = 'from';
const MARKETPLACE_ORIGIN_VALUE = 'marketplace';

const TYPE_PATHS: Readonly<Record<MarketplaceKindFilter, string>> = {
  plugin: '/portal/plugins/plugins',
  app: '/portal/plugins/mcp',
  skill: '/portal/plugins/skills',
  pipeline: '/portal/plugins/workflows',
  automation: '/portal/plugins/workflows',
  collection: '/portal/plugins/collections',
  agent: '/portal/plugins/agents',
  // `blueprint` is the internal kind; the URL uses the user-facing name.
  blueprint: '/portal/plugins/project-templates',
};

/**
 * The Marketplace type tab a public entry's detail leads back to. Pipelines
 * discovery is `?view=discover` on the route that is otherwise the owned
 * Pipelines home, which installed pipelines lead back to instead.
 */
function marketplaceDiscoveryPath(kind: MarketplaceKindFilter): string {
  return TYPE_PATHS[kind];
}

/** The type tab a kind's detail routes lead back to. */
export function remoteControlMarketplaceTypePath(
  kind: MarketplaceKindFilter,
): string {
  return marketplaceDiscoveryPath(kind);
}

/** Mark a detail navigation as originating inside Marketplace. */
export function remoteControlMarketplaceDetailPath(path: string): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}${MARKETPLACE_ORIGIN_PARAM}=${MARKETPLACE_ORIGIN_VALUE}`;
}

/**
 * Leave a detail: through browser history when Customize opened it, so its
 * search/category/scroll state survives; otherwise replace the deep link with
 * the entity list instead of creating a detail ↔ list loop. For flows that
 * must leave the page, such as after Unshare.
 */
export function useRemoteControlMarketplaceReturn(
  fallbackPath: string,
): () => void {
  const router = useRouter();
  const searchParams = useSearchParams();
  const openedFromMarketplace =
    searchParams.get(MARKETPLACE_ORIGIN_PARAM) === MARKETPLACE_ORIGIN_VALUE;

  return useCallback((): void => {
    if (openedFromMarketplace) {
      router.back();
      return;
    }
    router.replace(fallbackPath);
  }, [fallbackPath, openedFromMarketplace, router]);
}

/**
 * The Customize → type → entry trail of a detail route. An installed entry's
 * type crumb lands on that tab's Installed section; the trail has no separate
 * "Installed" crumb, as on desktop.
 */
export function remoteControlMarketplaceBreadcrumbItems(
  kind: MarketplaceKindFilter,
  title: string,
  installed = false,
  /** A user-authored title: session replay keeps a placeholder for it. */
  privateTitle = false,
): { label: string; href?: string; privateLabel?: boolean }[] {
  const typePath = installed
    ? `${TYPE_PATHS[kind]}#customize-section-installed`
    : marketplaceDiscoveryPath(kind);
  return [
    { label: REMOTE_CONTROL_MARKETPLACE_HEADING, href: MARKETPLACE_PATH },
    { label: marketplaceEntityTypeLabel(kind), href: typePath },
    { label: title, ...(privateTitle ? { privateLabel: true } : {}) },
  ];
}

/** Customize hierarchy shared by every signed-in Portal detail route. */
export function RemoteControlMarketplaceDetailBreadcrumbs({
  kind,
  title,
  installed = false,
  privateTitle = false,
}: {
  kind: MarketplaceKindFilter;
  title: string;
  installed?: boolean;
  /** A user-authored title: session replay keeps a placeholder for it. */
  privateTitle?: boolean;
}): JSX.Element {
  // The first crumb's padding sits outside the column, so its text lines up
  // with the detail content below.
  return (
    <div
      className="mx-auto pb-2 w-full max-w-3xl"
      data-testid="remote-control-marketplace-detail-breadcrumb"
    >
      <div className="-ml-1.5">
        <MarketplaceBreadcrumbs
          items={remoteControlMarketplaceBreadcrumbItems(
            kind,
            title,
            installed,
            privateTitle,
          )}
        />
      </div>
    </div>
  );
}
