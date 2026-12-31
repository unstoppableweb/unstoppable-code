import type { Metadata } from 'next';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import {
  appCanonicalOrigin,
  appCanonicalUrl,
  siteCanonicalUrl,
  type CanonicalScope,
} from '@/lib/seo/site-origin';
import {
  composeBrandTitle,
  withoutBrandTitleSuffixes,
} from '@/lib/brand-title';
import { socialImageForBrand, socialVideoForBrand } from '@/lib/social-image';

export interface ShareVideo {
  url: string;
  width: number;
  height: number;
  type: string;
}

export type ShareImage =
  | string
  | {
      url: string;
      width?: number;
      height?: number;
      type?: string;
      alt?: string;
    };

export interface BuildBrandMetadataOptions {
  brand: WebBrandRuntime;
  origin: URL;
  title?: string;
  absoluteTitle?: boolean;
  canonicalPath?: string;
  canonicalScope?: CanonicalScope;
  description?: string;
  url?: string | URL;
  index?: boolean;
  follow?: boolean;
  openGraphType?: 'website' | 'article';
  publishedTime?: string;
  modifiedTime?: string;
  authors?: string[];
  tags?: readonly string[];
  keywords?: readonly string[];
  images?: readonly ShareImage[];
  segmentImageFile?: boolean;
}

export { composeBrandTitle };

export function buildAbsoluteBrandTitle(
  title: string,
  brand: WebBrandRuntime,
): { absolute: string } {
  const words = (value: string): string =>
    ` ${value
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()} `;
  const normalized = withoutBrandTitleSuffixes(title, brand);
  const alreadyBranded = words(normalized).includes(words(brand.web.title));
  return {
    absolute: alreadyBranded ? normalized : composeBrandTitle(title, brand),
  };
}

export function buildBrandMetadata({
  brand,
  origin,
  title,
  absoluteTitle = false,
  canonicalPath,
  canonicalScope = 'marketing',
  description,
  url,
  index = true,
  follow = true,
  openGraphType = 'website',
  publishedTime,
  modifiedTime,
  authors,
  tags,
  keywords,
  images,
  segmentImageFile = false,
}: BuildBrandMetadataOptions): Metadata {
  const siteName = brand.web.title;
  const shareImages =
    images !== undefined && images.length > 0
      ? [...images]
      : segmentImageFile
        ? undefined
        : [socialImageForBrand(brand)];
  const usesRootCard =
    (images === undefined || images.length === 0) && !segmentImageFile;
  const shareVideo = usesRootCard ? socialVideoForBrand(brand) : undefined;
  const resolvedDescription = description ?? brand.web.description;
  const composedTitle = title
    ? absoluteTitle
      ? buildAbsoluteBrandTitle(title, brand).absolute
      : composeBrandTitle(title, brand)
    : siteName;
  const canonicalUrl =
    canonicalScope === 'app' ? appCanonicalUrl : siteCanonicalUrl;
  const metadataBase =
    canonicalScope === 'app' ? new URL(appCanonicalOrigin()) : origin;
  const canonical =
    canonicalPath === undefined ? undefined : canonicalUrl(canonicalPath);
  return {
    metadataBase,
    title: title
      ? absoluteTitle
        ? { absolute: composedTitle }
        : title
      : { default: siteName, template: `%s · ${siteName}` },
    ...(canonical === undefined ? {} : { alternates: { canonical } }),
    description: resolvedDescription,
    keywords: keywords === undefined ? undefined : [...keywords],
    icons: {
      icon:
        brand.assets.faviconSvgUrl === undefined
          ? brand.assets.webIconPngUrl
          : [
              {
                url: brand.assets.webIconPngUrl,
                type: 'image/png',
                sizes: '256x256',
              },
              {
                url: brand.assets.faviconSvgUrl,
                type: 'image/svg+xml',
                sizes: 'any',
              },
            ],
      shortcut: brand.assets.faviconSvgUrl ?? brand.assets.appIconPngUrl,
    },
    openGraph:
      openGraphType === 'article'
        ? {
            type: 'article',
            siteName,
            title: composedTitle,
            description: resolvedDescription,
            url: canonical ?? url ?? metadataBase,
            publishedTime,
            modifiedTime,
            authors,
            tags: tags === undefined ? undefined : [...tags],
            ...(shareImages === undefined ? {} : { images: shareImages }),
          }
        : {
            type: 'website',
            siteName,
            title: composedTitle,
            description: resolvedDescription,
            url: canonical ?? url ?? metadataBase,
            ...(shareImages === undefined ? {} : { images: shareImages }),
            ...(shareVideo === undefined
              ? {}
              : {
                  videos: [
                    {
                      ...shareVideo,
                      url: new URL(shareVideo.url, metadataBase).toString(),
                    },
                  ],
                }),
          },
    twitter: {
      card: 'summary_large_image',
      title: composedTitle,
      description: resolvedDescription,
      ...(shareImages === undefined ? {} : { images: shareImages }),
    },
    robots: {
      index,
      follow,
    },
  };
}
