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

/**
 * Opens the account's cloud source for a catalog. Cloud source ids are their
 * own UUIDs, so a catalog id or a desktop marketplace id never names one: the
 * two meet on the GitHub repo they publish from. Without a match there is no
 * page to open, and the caller keeps the marketplace's name as plain text.
 */
export function useRemoteControlMarketplaceSourceLink({
  marketplaceId,
  sourceUrl,
  enabled,
}: {
  marketplaceId: string;
  /** The paired desktop's source for this marketplace, when synced. */
  sourceUrl?: string;
  /** Reads the account's sources only while a page can show the link. */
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
