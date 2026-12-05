import { createHash } from 'node:crypto';
import { isValidElement, type ReactNode } from 'react';
import { safeErrorMeta } from '@canopy/backend-logging';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import {
  SOCIAL_IMAGE_HEADLINE,
  UNSTOPPABLE_SOCIAL_IMAGE_TITLE,
} from '@/lib/landing-copy';
import { loggerFor } from '@/lib/logger';
import type { ShareImage, ShareVideo } from '@/lib/metadata';
import {
  buildSocialImageCard,
  UNSTOPPABLE_SOCIAL_IMAGE_FONT_FAMILY,
} from '@/lib/social-image-card';
import { SOCIAL_IMAGE_TITLE_FONT_BASE64 } from '@/lib/social-image-font';

/** Size and type of the root `opengraph-image` share card. */
export const SOCIAL_IMAGE_SIZE = { width: 1200, height: 630 } as const;
export const SOCIAL_IMAGE_CONTENT_TYPE = 'image/png';

/** A font `next/og` loads for a card, in place of its built-in one. */
export interface SocialImageFont {
  name: string;
  data: Buffer;
  weight: 400;
  style: 'normal';
}

/**
 * The fonts the brand's share card sets in. Unstoppable's card uses the home
 * title's face; an empty list leaves `next/og` on its built-in font.
 */
export function socialImageFontsForBrand(
  brand: WebBrandRuntime,
): SocialImageFont[] {
  if (brand.id !== 'unstoppable-code') return [];
  return [
    {
      name: UNSTOPPABLE_SOCIAL_IMAGE_FONT_FAMILY,
      data: Buffer.from(SOCIAL_IMAGE_TITLE_FONT_BASE64, 'base64'),
      weight: 400,
      style: 'normal',
    },
  ];
}

/** What the brand's share card says, for its `alt` text. */
export function socialImageAltForBrand(brand: WebBrandRuntime): string {
  return brand.id === 'unstoppable-code'
    ? UNSTOPPABLE_SOCIAL_IMAGE_TITLE
    : SOCIAL_IMAGE_HEADLINE;
}

type CardValue =
  | string
  | number
  | null
  | CardValue[]
  | { [key: string]: CardValue };

type FunctionComponent = (props: unknown) => ReactNode;

const logger = loggerFor('social-image');

/** A plain function component; class components need `new`. */
function isFunctionComponent(type: unknown): type is FunctionComponent {
  if (typeof type !== 'function') return false;
  const prototype: unknown = type.prototype;
  return !(
    typeof prototype === 'object' &&
    prototype !== null &&
    'isReactComponent' in prototype
  );
}

/**
 * Plain data for a Satori element tree. Function components are called the way
 * Satori calls them, so the result holds every string, style, and SVG path the
 * renderer draws; functions and other unrenderable values drop out. Element
 * types it can't expand (class components, `memo`, `forwardRef`, `lazy`)
 * throw, because their output would otherwise be missing from the digest.
 */
function cardValue(node: unknown): CardValue {
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map(cardValue);
  if (isValidElement(node)) {
    const { type } = node;
    if (isFunctionComponent(type)) return cardValue(type(node.props));
    if (typeof type === 'string' || typeof type === 'symbol') {
      return {
        type: typeof type === 'string' ? type : 'fragment',
        props: cardValue(node.props),
      };
    }
    throw new Error(
      'Share card elements must be host elements, fragments, or plain function components.',
    );
  }
  if (node !== null && typeof node === 'object') {
    const entries: { [key: string]: CardValue } = {};
    for (const [key, value] of Object.entries(node)) {
      entries[key] = cardValue(value);
    }
    return entries;
  }
  return null;
}

const versions = new WeakMap<WebBrandRuntime, string>();

/**
 * Digest of everything the brand's share card draws. The renderer itself
 * (Satori, its default font, `next/og` options) isn't part of it, so a Next.js
 * upgrade that changes the card's pixels alone keeps the old URL.
 */
export function socialImageVersion(brand: WebBrandRuntime): string {
  const cached = versions.get(brand);
  if (cached !== undefined) return cached;
  const version = createHash('sha256')
    .update(
      JSON.stringify({
        size: SOCIAL_IMAGE_SIZE,
        card: cardValue(buildSocialImageCard(brand)),
      }),
    )
    .digest('hex')
    .slice(0, 16);
  versions.set(brand, version);
  return version;
}

/** Falls back to the unversioned URL so a card bug never breaks page metadata. */
function versionedSocialImageUrl(brand: WebBrandRuntime): string {
  try {
    return `/opengraph-image?v=${socialImageVersion(brand)}`;
  } catch (error) {
    logger.warn('Share card could not be versioned', {
      brand: brand.id,
      ...safeErrorMeta(error),
    });
    return '/opengraph-image';
  }
}

/**
 * The root share card, addressed by what it draws. Next.js versions the
 * file-based `opengraph-image` URL by that route file's source only, so copy
 * changes kept the old URL and link unfurlers kept their cached cards. This
 * URL changes whenever the card does. The route ignores the query.
 */
export function socialImageForBrand(brand: WebBrandRuntime): ShareImage {
  return {
    url: versionedSocialImageUrl(brand),
    ...SOCIAL_IMAGE_SIZE,
    type: SOCIAL_IMAGE_CONTENT_TYPE,
    alt: socialImageAltForBrand(brand),
  };
}

/**
 * Unstoppable's share card as a loop: the same card with the sunflower's wave
 * running through it at twice the page's speed (Daniil, 2026-12-04), 1200 ×
 * 630, one wave period long (about 3.9 seconds) so the end meets the start.
 * The disc does not turn in it, as that would not loop. Its first frame is
 * the still card.
 *
 * A file, not a route: it was rendered once from the card (the card's PNG
 * with the sunflower redrawn per frame, encoded as H.264) and must be
 * rendered again when the card changes. The name carries the file's hash.
 */
const UNSTOPPABLE_SOCIAL_VIDEO_URL =
  '/landing/social/share-card.c0166684a7129680.mp4';

/**
 * The moving form of the root share card, for the previews that play
 * `og:video`. Only brands with a rendered loop have one.
 */
export function socialVideoForBrand(
  brand: WebBrandRuntime,
): ShareVideo | undefined {
  if (brand.id !== 'unstoppable-code') return undefined;
  return {
    url: UNSTOPPABLE_SOCIAL_VIDEO_URL,
    ...SOCIAL_IMAGE_SIZE,
    type: 'video/mp4',
  };
}
