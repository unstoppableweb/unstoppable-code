'use client';

import { useRouter } from 'next/navigation';
import { useMemo } from 'react';
import { githubRepoRef } from '@canopy/ui-app/capability';
import {
  useMarketplaceSources,
  useMarketplaceSourcesAccess,
} from '@canopy/ui-app/marketplace-sources';
import { systemCatalogGithubRepo } from '@canopy/protocol/plugins';
import { marketplaceSourceDetailPath } from './marketplace-tabs';

export function useRemoteControlMarketplaceSourceLink({
  marketplaceId,
  sourceUrl,
  enabled,
}: {
  marketplaceId: string;
  sourceUrl?: string;
  enabled: boolean;
}): (() => void) | undefined {
  const router = useRouter();
  const access = useMarketplaceSourcesAccess();
  const { sources } = useMarketplaceSources(access, {
    enabled: enabled && access.client !== null,
  });
  const repo =
    githubRepoRef(sourceUrl) ??
    githubRepoRef(systemCatalogGithubRepo(marketplaceId));
  const sourceId = repo
    ? sources?.find((source) => githubRepoRef(source.sourceUrl) === repo)?.id
    : undefined;
  return useMemo(
    () =>
      sourceId === undefined
        ? undefined
        : (): void => router.push(marketplaceSourceDetailPath(sourceId)),
    [router, sourceId],
  );
}
