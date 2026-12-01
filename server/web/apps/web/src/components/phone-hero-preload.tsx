'use client';

import { buildPhoneHeroPreloads } from '@/lib/marketing-phone-hero';
import { PHONE_HERO_ASSETS } from '@/lib/marketing-phone-hero-assets';

/**
 * SSR hoists these explicit links without RSC adding another HTTP/HTML hint.
 * Low priority leaves the font/text LCP ahead on short viewports; the image's
 * prepaint selector promotes the chosen request only when the hero is visible.
 * The request default can differ from a stored override. ThemeProvider remains
 * the sole storage reader; that case can transfer one unused default image.
 */
export function PhoneHeroPreload({
  nonce,
  defaultColorMode,
}: {
  nonce?: string;
  defaultColorMode: 'light' | 'dark' | 'system';
}) {
  return buildPhoneHeroPreloads(PHONE_HERO_ASSETS, defaultColorMode).map(
    ({ href, media }) => (
      <link
        key={href}
        rel="preload"
        as="image"
        type="image/webp"
        href={href}
        media={media}
        fetchPriority="low"
        nonce={nonce}
      />
    ),
  );
}
