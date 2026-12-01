'use client';

import { INTER_NORMAL_LATIN_ASSET } from '@/lib/inter-normal-latin-asset';

/**
 * Preloads the primary normal Inter face once, as a `<link>` that SSR hoists
 * into `<head>`.
 *
 * This is a Client Component on purpose. When a Server Component renders
 * `<link rel="preload">`, React's server-component renderer also turns it into
 * a preload hint. SSR then emits that hint as well, either as a second `<link>`
 * or as a `Link` response header, so the font would be preloaded twice. A
 * `preload()` call alone avoids the duplicate but leaves the placement to
 * timing: header or tag, and the browser can add a late tag when only the
 * header arrived.
 */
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
