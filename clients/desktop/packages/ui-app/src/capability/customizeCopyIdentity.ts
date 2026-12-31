import { useMemo } from 'react';
import { customizePublisherLogoKey } from '@canopy/ui-shared/components';
import { entryIsBuiltIn, type UnifiedPluginEntry } from '@canopy/ui-shared/lib';
import { curatedLogoKey } from '@canopy/ui-shared/lib/curated-logo-key';
import { curatedPluginLogo } from '@canopy/ui-shared/lib/curated-plugin-logos';
import { CUSTOMIZE_BRAND_LOGOS as MCP_BRAND_LOGOS } from '@canopy/ui-shared/lib/mcp-brand-logos';
import { siteBrandKey, siteIconUrl } from './catalogIntegrationKey';
import {
  githubOwnerAvatarUrl,
  marketplacePluginListingWithCopies,
  type UnifiedMarketplaceInput,
} from './unifiedPluginEntries';

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

function catalogMark(entry: UnifiedPluginEntry): string | undefined {
  const key = curatedLogoKey(entry);
  return key !== undefined &&
    Object.prototype.hasOwnProperty.call(MCP_BRAND_LOGOS, key)
    ? MCP_BRAND_LOGOS[key]
    : undefined;
}

const KNOWN_PUBLISHER_LOGOS: Readonly<
  Record<string, { readonly brand?: string; readonly github?: string }>
> = {
  anthropic: { github: 'anthropics' },
  openai: { brand: 'openai' },
  github: { brand: 'github' },
  microsoft: { brand: 'microsoft-365' },
  google: { github: 'google' },
  vercel: { brand: 'vercel' },
};

type LogoFields = Pick<
  UnifiedPluginEntry,
  'logoUrl' | 'bundledLogo' | 'brandMark' | 'logoDerived'
>;

function publisherLogo(publisher: string | undefined): LogoFields | undefined {
  const name = publisher?.trim();
  if (!name) return undefined;
  const known = KNOWN_PUBLISHER_LOGOS[name.toLowerCase()];
  if (known?.brand !== undefined && MCP_BRAND_LOGOS[known.brand] !== undefined)
    return { bundledLogo: MCP_BRAND_LOGOS[known.brand], logoDerived: true };
  if (known?.github !== undefined) {
    const avatar = githubOwnerAvatarUrl(`https://github.com/${known.github}`);
    if (avatar !== undefined) return { logoUrl: avatar, logoDerived: true };
  }
  const key = customizePublisherLogoKey({ authorName: name });
  return key !== undefined
    ? { bundledLogo: MCP_BRAND_LOGOS[key], logoDerived: true }
    : undefined;
}

const CORPORATE_SUFFIX =
  /[\s,]+(inc\.?|llc|ltd\.?|corp\.?|corporation|co\.?)$/i;

function publisherOrgAvatar(
  publisher: string | undefined,
): LogoFields | undefined {
  const name = publisher?.trim().replace(CORPORATE_SUFFIX, '');
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(name)) return undefined;
  const avatar = githubOwnerAvatarUrl(
    `https://github.com/${name.toLowerCase()}`,
  );
  return avatar !== undefined
    ? { logoUrl: avatar, logoDerived: true }
    : undefined;
}

function hasOwnLogo(entry: UnifiedPluginEntry): boolean {
  return (
    entry.bundledLogo !== undefined ||
    entry.brandMark === true ||
    hasText(entry.logoUrl) ||
    catalogMark(entry) !== undefined
  );
}

export function customizeDiscoveryIdentity(
  entry: UnifiedPluginEntry,
): UnifiedPluginEntry {
  const next: UnifiedPluginEntry = { ...entry };
  if (entry.ref.type === 'curated-mcp' && entry.state === 'available')
    next.installedVia = undefined;
  if (!hasText(entry.authorName) && hasText(entry.derivedPublisher)) {
    next.authorName = entry.derivedPublisher;
    next.publisherDerived = true;
    if (!hasText(entry.ownershipLabel))
      next.ownershipLabel = entry.derivedPublisher;
  }
  if (entryIsBuiltIn(entry)) next.brandMark = true;
  const curated = curatedPluginLogo(entry);
  if (curated !== undefined) {
    next.bundledLogo = curated;
    next.logoDerived = undefined;
    return next;
  }
  const mark = catalogMark(next);
  if (next.bundledLogo === undefined && mark !== undefined)
    next.bundledLogo = mark;
  if (hasOwnLogo(next)) return next;
  const hostKey = siteBrandKey(entry.siteUrl);
  const fallback =
    (hostKey !== undefined &&
    Object.prototype.hasOwnProperty.call(MCP_BRAND_LOGOS, hostKey)
      ? { bundledLogo: MCP_BRAND_LOGOS[hostKey], logoDerived: true as const }
      : undefined) ??
    publisherLogo(next.authorName) ??
    (hasText(entry.derivedLogoUrl)
      ? { logoUrl: entry.derivedLogoUrl, logoDerived: true as const }
      : undefined) ??
    ((): LogoFields | undefined => {
      const icon = siteIconUrl(entry.siteUrl);
      return icon !== undefined
        ? { logoUrl: icon, logoDerived: true }
        : undefined;
    })() ??
    publisherOrgAvatar(next.authorName);
  return fallback !== undefined ? { ...next, ...fallback } : next;
}

function logoRank(entry: UnifiedPluginEntry): number {
  const guess = entry.logoDerived === true;
  if (entry.brandMark === true || catalogMark(entry) !== undefined) return 0;
  if (entry.bundledLogo !== undefined) return guess ? 2 : 0;
  if (hasText(entry.logoUrl)) return guess ? 3 : 1;
  return 4;
}

function logoOf(entry: UnifiedPluginEntry): LogoFields {
  return {
    logoUrl: entry.logoUrl,
    bundledLogo: entry.bundledLogo ?? catalogMark(entry),
    brandMark: entry.brandMark,
    logoDerived: entry.logoDerived,
  };
}

export function withCopiesIdentity(
  row: UnifiedPluginEntry,
  copies: readonly UnifiedPluginEntry[],
): UnifiedPluginEntry {
  const candidates = [row, ...copies];
  const publisher =
    candidates.find(
      (copy) => hasText(copy.authorName) && copy.publisherDerived !== true,
    ) ?? candidates.find((copy) => hasText(copy.authorName));
  const logo = candidates.reduce((best, copy) =>
    logoRank(copy) < logoRank(best) ? copy : best,
  );
  const next: UnifiedPluginEntry = { ...row };
  if (publisher !== undefined && publisher !== row) {
    next.authorName = publisher.authorName;
    next.publisherDerived = publisher.publisherDerived;
    if (!hasText(row.ownershipLabel) || row.ownershipLabel === row.authorName)
      next.ownershipLabel = publisher.authorName;
  }
  if (logo !== row && logoRank(logo) < logoRank(row))
    Object.assign(next, logoOf(logo));
  return next;
}

export function marketplacePluginTileListing(
  marketplaces: readonly UnifiedMarketplaceInput[],
  ref: { marketplaceId: string; pluginName: string },
): UnifiedPluginEntry | undefined {
  const found = marketplacePluginListingWithCopies(marketplaces, ref);
  if (found === undefined) return undefined;
  return found.copies.length > 0
    ? withCopiesIdentity(found.listing, found.copies)
    : found.listing;
}

export function useCustomizeEntryIdentity(
  entry: UnifiedPluginEntry,
): UnifiedPluginEntry {
  return useMemo(() => customizeDiscoveryIdentity(entry), [entry]);
}
