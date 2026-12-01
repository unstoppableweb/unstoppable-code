// ---------------------------------------------------------------------------
// Edge and browser caching for the static marketing images in `public/`.
//
// IMPORTANT: this module is imported by `next.config.ts`, which Next transpiles
// before the `@/*` path alias exists and which cannot import workspace
// packages. Keep it dependency-free.
// ---------------------------------------------------------------------------

/**
 * `Cache-Control` for public marketing images: one day in browsers, seven days
 * at Fastly, which takes its TTL from these origin headers.
 *
 * Next serves `public/` files with `max-age=0`, so without this every request
 * (the homepage LCP hero included) went back to origin. The names are NOT
 * content-hashed and nothing purges Fastly on deploy, so do not raise this to
 * `immutable` or a year: a replaced image would stay stale that long.
 *
 * Even at this value, a replaced image can be served stale for up to about
 * nine days (a week at the edge, a day of stale-while-revalidate, a day in
 * browsers). Ship a changed image under a new file name, or purge it at Fastly.
 *
 * `/_next/image` takes its own browser TTL from the source's `s-maxage` (Next's
 * image optimizer reads it before `max-age`), so optimized variants of these
 * images are cached for up to seven days in browsers, not one.
 */
export const PUBLIC_IMAGE_CACHE_CONTROL =
  'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400';

/**
 * `public/` directories whose images are covered. Each is also an
 * `ASSET_PREFIX_GUARDS` entry in `src/proxy.ts`, so its responses never carry
 * attribution cookies or an auth bounce that a shared cache could replay.
 * Next matches these sources case-insensitively while the guard does not, so
 * `/Landing/x.png` does reach the proxy's sign-in bounce, which sets
 * `no-store` to outrank this header.
 *
 * `public/blog` and `public/support` are deliberately absent: they share their
 * prefix with HTML routes and pass through the proxy's page branches.
 */
export const PUBLIC_IMAGE_DIRECTORIES: readonly string[] = [
  'landing',
  'brand',
  'store-badges',
];

/** Root-level `public/` images, matched exactly. */
export const PUBLIC_ROOT_IMAGES: readonly string[] = [
  'icon.png',
  'mobile-app-hero.png',
];

/**
 * Only image extensions match. `/landing/` also holds the hashed Inter fonts
 * and the `/landing/themes/[file]` route, which set their own year-long
 * immutable headers, so a bare `/landing/:path*` would collide with them.
 */
export const PUBLIC_IMAGE_EXTENSIONS: readonly string[] = [
  'webp',
  'avif',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'ico',
];

/** One `next.config.ts` `headers()` entry. */
export interface PublicImageCacheHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

function escapeForSource(value: string): string {
  return value.replace(/[.\\]/g, '\\$&');
}

/**
 * The `headers()` rules `next.config.ts` returns. Kept here rather than inline
 * so a test can assert the shipped rules (`next.config.ts` itself is not
 * loadable under Jest).
 */
export function buildPublicImageCacheHeaderRules(): PublicImageCacheHeaderRule[] {
  const headers = [{ key: 'Cache-Control', value: PUBLIC_IMAGE_CACHE_CONTROL }];
  const directories = PUBLIC_IMAGE_DIRECTORIES.join('|');
  const extensions = PUBLIC_IMAGE_EXTENSIONS.join('|');
  const rootImages = PUBLIC_ROOT_IMAGES.map(escapeForSource).join('|');
  return [
    {
      source: `/:imageDir(${directories})/:imagePath(.+\\.(?:${extensions}))`,
      headers,
    },
    { source: `/:rootImage(${rootImages})`, headers },
  ];
}
