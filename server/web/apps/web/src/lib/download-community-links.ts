import type { BrandWebMarketing } from '@canopy/protocol/brand';

export type DownloadCommunityPlatform = 'x' | 'linkedin' | 'reddit' | 'discord';

export interface DownloadCommunityLink {
  platform: DownloadCommunityPlatform;
  label: string;
  href: string | null;
}

const COMMUNITIES: readonly {
  platform: DownloadCommunityPlatform;
  label: string;
  aliases: readonly string[];
}[] = [
  {
    platform: 'x',
    label: 'X',
    aliases: ['x', 'x.com', 'twitter', 'x (twitter)'],
  },
  { platform: 'linkedin', label: 'LinkedIn', aliases: ['linkedin'] },
  { platform: 'reddit', label: 'Reddit', aliases: ['reddit'] },
  { platform: 'discord', label: 'Discord', aliases: ['discord'] },
];

function communityHref(href: string | undefined): string | null {
  const value = href?.trim();
  if (
    !value ||
    !/^https:\/\//i.test(value) ||
    /[\u0000-\u0020\\]/.test(value)
  ) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      url.hostname &&
      !url.username &&
      !url.password
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Resolve only this brand's configured destinations, in display order. */
export function resolveDownloadCommunityLinks(
  marketing?: Pick<BrandWebMarketing, 'socialLinks'> | null,
): DownloadCommunityLink[] {
  return COMMUNITIES.map(
    ({ platform, label, aliases }): DownloadCommunityLink => {
      const match = marketing?.socialLinks.find((link): boolean =>
        aliases.includes(link.label.trim().toLowerCase()),
      );
      return { platform, label, href: communityHref(match?.href) };
    },
  );
}
