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

export const SOCIAL_IMAGE_SIZE = { width: 1200, height: 630 } as const;
export const SOCIAL_IMAGE_CONTENT_TYPE = 'image/png';

export interface SocialImageFont {
  name: string;
  data: Buffer;
  weight: 400;
  style: 'normal';
}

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

function isFunctionComponent(type: unknown): type is FunctionComponent {
  if (typeof type !== 'function') return false;
  const prototype: unknown = type.prototype;
  return !(
    typeof prototype === 'object' &&
    prototype !== null &&
    'isReactComponent' in prototype
  );
}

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

export function socialImageForBrand(brand: WebBrandRuntime): ShareImage {
  return {
    url: versionedSocialImageUrl(brand),
    ...SOCIAL_IMAGE_SIZE,
    type: SOCIAL_IMAGE_CONTENT_TYPE,
    alt: socialImageAltForBrand(brand),
  };
}

const UNSTOPPABLE_SOCIAL_VIDEO_URL =
  '/landing/social/share-card.c0166684a7129680.mp4';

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
