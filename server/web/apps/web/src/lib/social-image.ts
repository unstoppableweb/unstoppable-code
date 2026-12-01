import { createHash } from 'node:crypto';
import { isValidElement, type ReactNode } from 'react';
import { safeErrorMeta } from '@canopy/backend-logging';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { SOCIAL_IMAGE_HEADLINE } from '@/lib/landing-copy';
import { loggerFor } from '@/lib/logger';
import type { ShareImage } from '@/lib/metadata';
import { buildSocialImageCard } from '@/lib/social-image-card';

/** Size and type of the root `opengraph-image` share card. */
export const SOCIAL_IMAGE_SIZE = { width: 1200, height: 630 } as const;
export const SOCIAL_IMAGE_CONTENT_TYPE = 'image/png';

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
    alt: SOCIAL_IMAGE_HEADLINE,
  };
}
