import type { Metadata } from 'next';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import {
  appCanonicalOrigin,
  appCanonicalUrl,
  siteCanonicalUrl,
  type CanonicalScope,
} from '@/lib/seo/site-origin';
import { socialImageForBrand, socialVideoForBrand } from '@/lib/social-image';

/** A share video, for the `og:video` tags. */
export interface ShareVideo {
  url: string;
  width: number;
  height: number;
  type: string;
}

/** A share image that both OpenGraph and Twitter metadata accept. */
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
  /** Brand resolved for the current request hostname. */
  brand: WebBrandRuntime;
  /** Marketing metadata base; app scope uses the configured app origin instead. */
  origin: URL;
  /**
   * Page-specific title. Composed with the brand site name for the document
   * title (via the root template) and OpenGraph/Twitter titles. When omitted,
   * the brand site name is used and the title template is exported so child
   * segments compose against it.
   */
  title?: string;
  /** Compose exactly once, without inheriting a parent title template. */
  absoluteTitle?: boolean;
  /** Public pathname only; query, fragment, and trailing slashes are omitted. */
  canonicalPath?: string;
  /** App/auth routes stay on BETTER_AUTH_URL, independently of marketing. */
  canonicalScope?: CanonicalScope;
  /** Page-specific description; defaults to the brand web description. */
  description?: string;
  /**
   * Canonical page URL for `og:url`. Defaults to `origin` (the site root). Pass
   * the canonical page URL on non-root routes so shared links unfurl with the
   * correct `og:url` instead of pointing at `/`.
   */
  url?: string | URL;
  /** Whether the route should be indexed. Defaults to `true`. */
  index?: boolean;
  /**
   * Whether crawlers may follow links on the route. Independent of `index`
   * (e.g. `noindex, follow` is valid). Defaults to `true`.
   */
  follow?: boolean;
  /** OpenGraph object kind. Blog posts pass `article`; defaults to `website`. */
  openGraphType?: 'website' | 'article';
  /** Article publication date in ISO form. */
  publishedTime?: string;
  /** Article modification date in ISO form. */
  modifiedTime?: string;
  /** Canonical author profile URLs for article metadata. */
  authors?: string[];
  /** Article tags for OpenGraph consumers. */
  tags?: readonly string[];
  /**
   * Topical keywords, emitted as `<meta name="keywords">`. Blog articles also
   * mirror these into schema.org `BlogPosting.keywords`, which is where they
   * actually earn their keep — Google has ignored the meta tag since 2009; it
   * is emitted for LLM crawlers and parity with the corpus.
   */
  keywords?: readonly string[];
  /**
   * OpenGraph and Twitter preview images, as URLs or sized descriptors.
   * Defaults to the brand's root share card when omitted or empty.
   */
  images?: readonly ShareImage[];
  /**
   * The route segment has its own `opengraph-image` file. Config images
   * replace a file image, so none are emitted and Next.js uses the file for
   * both `og:image` and `twitter:image`. Ignored when `images` is non-empty.
   */
  segmentImageFile?: boolean;
}

function withoutBrandTitleSuffixes(
  title: string,
  brand: WebBrandRuntime,
): string {
  let normalized = title.trim();
  const suffixes = [' · ', ' | ', ' - ', ' — '].map(
    (separator) => `${separator}${brand.web.title}`,
  );
  let suffix = suffixes.find((candidate) => normalized.endsWith(candidate));
  while (suffix) {
    normalized = normalized.slice(0, -suffix.length).trimEnd();
    suffix = suffixes.find((candidate) => normalized.endsWith(candidate));
  }
  return normalized;
}

/** Page title followed by the brand site name, as used in shared titles. */
export function composeBrandTitle(
  title: string,
  brand: WebBrandRuntime,
): string {
  const normalized = withoutBrandTitleSuffixes(title, brand);
  return normalized === brand.web.title
    ? normalized
    : `${normalized} · ${brand.web.title}`;
}

/** Bypass the root template when a marketing title already names the brand. */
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

/**
 * Brand-aware metadata builder. Uses resolved brand inputs and configured
 * canonical origins (no `headers()` access), so it tests without Next internals, per the
 * apps/web service-layer standard.
 *
 * Emits brand-resolved OpenGraph + Twitter card metadata plus an absolute
 * `metadataBase` so links unfurl on Slack / iMessage / X / Discord / LinkedIn.
 *
 * Every result carries a share image. Next.js replaces a parent segment's
 * `openGraph` and `twitter` objects instead of merging them, so a route that
 * set its own titles without images used to drop the root card and unfurl as
 * a large card with an empty image slot. Callers without a page-specific image
 * get the versioned root card from `socialImageForBrand`; a segment with its
 * own `opengraph-image` file passes `segmentImageFile` instead.
 */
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
  // The root card's loop goes with the root card only: a page with its own
  // image must not unfurl as the home page's video.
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
    // Producers hold readonly arrays off `BlogPost`; Next's types want mutable.
    // Resolve the mismatch once here rather than at every call site.
    keywords: keywords === undefined ? undefined : [...keywords],
    icons: {
      // The flat mark follows the browser's color scheme (Daniil,
      // 2026-12-02: black in a light browser, white in a dark one). It comes
      // last and sized `any`, so browsers that take SVG favicons pick it;
      // the rest keep the PNG.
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
      // The flat mark here too (Daniil, 2026-12-04). A `shortcut icon` link
      // carries no size, and Chrome takes an unsized PNG over the SVG, so
      // with the PNG here the tab kept the old icon.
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
            // Next.js resolves share images against `metadataBase` but
            // leaves a video's URL as written, so it is made absolute here.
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
