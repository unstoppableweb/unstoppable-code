import { ImageResponse } from 'next/og';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { SOCIAL_IMAGE_HEADLINE } from '@/lib/landing-copy';
import {
  SOCIAL_IMAGE_CONTENT_TYPE,
  SOCIAL_IMAGE_SIZE,
  socialImageFontsForBrand,
} from '@/lib/social-image';
import { buildSocialImageCard } from '@/lib/social-image-card';

/**
 * Dynamic branded OpenGraph / Twitter share image.
 *
 * Rendering is brand-resolved per request hostname, so every current and future
 * brand gets a correct share card with no static design asset. The homepage
 * copy is unconditional: this route must not evaluate feature flags.
 *
 * `buildBrandMetadata` references this route through `socialImageForBrand`
 * for every page without its own share image; the `?v=` query changes with
 * the card's content.
 * That replaces the URL Next.js would inject, which is versioned by this
 * file's source only and kept stale unfurls alive after copy changes.
 */

// Buffer (for the SVG data URI) requires the Node.js runtime.
export const runtime = 'nodejs';

export const size = SOCIAL_IMAGE_SIZE;
export const contentType = SOCIAL_IMAGE_CONTENT_TYPE;
export const alt = SOCIAL_IMAGE_HEADLINE;

export default async function OpengraphImage(): Promise<ImageResponse> {
  const brand = await getBrandForCurrentRequest();
  const fonts = socialImageFontsForBrand(brand);
  return new ImageResponse(buildSocialImageCard(brand), {
    ...SOCIAL_IMAGE_SIZE,
    // Without fonts of its own the card sets in the built-in one.
    ...(fonts.length > 0 ? { fonts } : {}),
  });
}
