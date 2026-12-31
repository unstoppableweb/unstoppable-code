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
  blueprint: '/portal/plugins/project-templates',
};

function marketplaceDiscoveryPath(kind: MarketplaceKindFilter): string {
  return TYPE_PATHS[kind];
}

export function remoteControlMarketplaceTypePath(
  kind: MarketplaceKindFilter,
): string {
  return marketplaceDiscoveryPath(kind);
}

export function remoteControlMarketplaceDetailPath(path: string): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}${MARKETPLACE_ORIGIN_PARAM}=${MARKETPLACE_ORIGIN_VALUE}`;
}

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

export function remoteControlMarketplaceBreadcrumbItems(
  kind: MarketplaceKindFilter,
  title: string,
  installed = false,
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

export function RemoteControlMarketplaceDetailBreadcrumbs({
  kind,
  title,
  installed = false,
  privateTitle = false,
}: {
  kind: MarketplaceKindFilter;
  title: string;
  installed?: boolean;
  privateTitle?: boolean;
}): JSX.Element {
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
