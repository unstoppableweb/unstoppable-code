'use client';

import { INTER_NORMAL_LATIN_ASSET } from '@/lib/inter-normal-latin-asset';

export function InterNormalPreload({ nonce }: { nonce?: string }) {
  return (
    <link
      rel="preload"
      as="font"
      type="font/woff2"
      crossOrigin="anonymous"
      nonce={nonce}
      href={INTER_NORMAL_LATIN_ASSET}
    />
  );
}
