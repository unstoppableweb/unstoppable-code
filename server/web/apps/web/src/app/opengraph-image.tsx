import { ImageResponse } from 'next/og';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { SOCIAL_IMAGE_HEADLINE } from '@/lib/landing-copy';
import {
  SOCIAL_IMAGE_CONTENT_TYPE,
  SOCIAL_IMAGE_SIZE,
  socialImageFontsForBrand,
} from '@/lib/social-image';
import { buildSocialImageCard } from '@/lib/social-image-card';

export const runtime = 'nodejs';

export const size = SOCIAL_IMAGE_SIZE;
export const contentType = SOCIAL_IMAGE_CONTENT_TYPE;
export const alt = SOCIAL_IMAGE_HEADLINE;

export default async function OpengraphImage(): Promise<ImageResponse> {
  const brand = await getBrandForCurrentRequest();
  const fonts = socialImageFontsForBrand(brand);
  return new ImageResponse(buildSocialImageCard(brand), {
    ...SOCIAL_IMAGE_SIZE,
    ...(fonts.length > 0 ? { fonts } : {}),
  });
}
