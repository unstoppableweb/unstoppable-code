'use client';

import { buildPhoneHeroPreloads } from '@/lib/marketing-phone-hero';
import { PHONE_HERO_ASSETS } from '@/lib/marketing-phone-hero-assets';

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
