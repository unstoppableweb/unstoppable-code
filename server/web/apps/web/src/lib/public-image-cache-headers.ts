export const PUBLIC_IMAGE_CACHE_CONTROL =
  'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400';

export const PUBLIC_IMAGE_DIRECTORIES: readonly string[] = [
  'landing',
  'brand',
  'store-badges',
];

export const PUBLIC_ROOT_IMAGES: readonly string[] = [
  'icon.png',
  'mobile-app-hero.png',
];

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

export const ARTICLE_IMAGE_CACHE_CONTROL =
  'public, max-age=3600, s-maxage=86400';

const ARTICLE_IMAGE_PATH = new RegExp(
  `^/(?:blog/(?!(?:authors|categories|page)/)[a-z0-9-]+|support/[a-z0-9-]+/[a-z0-9-]+)/[a-z0-9-]+\\.(?:${PUBLIC_IMAGE_EXTENSIONS.join('|')})$`,
);

export function isArticleImageRequest(
  method: string,
  pathname: string,
): boolean {
  return (
    (method === 'GET' || method === 'HEAD') && ARTICLE_IMAGE_PATH.test(pathname)
  );
}

export interface PublicImageCacheHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

function escapeForSource(value: string): string {
  return value.replace(/[.\\]/g, '\\$&');
}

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
