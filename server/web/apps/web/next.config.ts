import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { buildNoindexHeaderRules } from './src/lib/robots-policy';
import { buildNoReferrerHeaderRules } from './src/lib/capability-url-headers';
import { buildPublicImageCacheHeaderRules } from './src/lib/public-image-cache-headers';
import removedBlogRedirects from './src/lib/blog/removed-blog-redirects.json';
import { version as canopyVersion } from '../../package.json';
import { marketplaceRedirects } from './src/lib/marketplace/marketplace-redirects';
import { retiredBillingRedirects } from './src/lib/retired-billing-redirects';
import { storeShortLinkRedirects } from './src/lib/mobile/store-short-links';
import { WEB_BRANDS } from '../../.cache/brand/web-brands';
import { MAX_PROXY_REQUEST_BODY_BYTES } from './src/lib/pipelines/pipeline-size-limits';
import { INTER_ITALIC_ASSET } from './src/lib/inter-italic-asset';
import { INTER_NORMAL_LATIN_ASSET } from './src/lib/inter-normal-latin-asset';
import * as hostedBuild from './src/hosted/registry.build';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const GCS_BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

function marketingImagePatterns(): NonNullable<
  NonNullable<NextConfig['images']>['remotePatterns']
> {
  if (process.env.NEXT_PUBLIC_CANOPY_MARKETING_IMAGES_UNOPTIMIZED === 'true')
    return [];
  return [
    {
      protocol: 'https',
      hostname: 'storage.googleapis.com',
      pathname: '/unstoppable-client-assets/images/homepage/**',
    },
  ];
}

function userAssetImagePatterns(): NonNullable<
  NonNullable<NextConfig['images']>['remotePatterns']
> {
  const buckets = (process.env.CANOPY_WEB_IMAGE_BUCKETS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const patterns: NonNullable<
    NonNullable<NextConfig['images']>['remotePatterns']
  > = [];
  for (const bucket of buckets) {
    if (!GCS_BUCKET_NAME.test(bucket)) {
      throw new Error(
        `CANOPY_WEB_IMAGE_BUCKETS: ${JSON.stringify(bucket)} is not a bucket name.`,
      );
    }
    patterns.push({
      protocol: 'https',
      hostname: 'storage.googleapis.com',
      pathname: `/${bucket}/**`,
    });
  }
  return patterns;
}

const brandAliases = {
  '@canopy/brand/web': '../../.cache/brand/web-brands.ts',
  '@canopy/brand/current': '../../.cache/brand/current/desktop-brand.ts',
};

const nextConfig: NextConfig = {
  output: 'standalone',
  env: { NEXT_PUBLIC_CANOPY_VERSION: canopyVersion },
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  experimental: {
    agentUpgrade: false,
    proxyClientMaxBodySize: MAX_PROXY_REQUEST_BODY_BYTES,
    ...(process.env.NEXT_DIST_DIR
      ? { turbopackFileSystemCacheForDev: false }
      : {}),
  },
  typescript: { ignoreBuildErrors: true },
  outputFileTracingRoot: repoRoot,
  serverExternalPackages: [
    '@google-cloud/pubsub',
    'nodemailer',
    ...hostedBuild.serverExternalPackages,
  ],
  outputFileTracingIncludes: hostedBuild.outputFileTracingIncludes,
  transpilePackages: [
    '@canopy/mcp-oauth-core',
    '@canopy/agent-actions',
    '@canopy/remote-session',
    '@canopy/protocol',
    '@canopy/pipeline-interop',
    '@canopy/artifact-crypto',
    '@canopy/ui-shared',
    '@canopy/ui-rich',
    '@canopy/app-core',
    '@canopy/ipc-canopy-client',
    '@canopy/app-state',
    '@canopy/core-client',
    '@canopy/core-transport',
    '@canopy/ui-app',
    '@canopy/memory-engine',
    '@canopy/memory-consolidation',
    '@canopy/email-events',
    '@canopy/email-templates',
    '@canopy/pubsub',
  ],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'lh3.googleusercontent.com',
      },
      ...userAssetImagePatterns(),
      ...marketingImagePatterns(),
    ],
  },
  turbopack: {
    root: repoRoot,
    resolveAlias: brandAliases,
  },
  async headers() {
    return [
      ...buildNoindexHeaderRules(),
      ...buildNoReferrerHeaderRules(),
      ...buildPublicImageCacheHeaderRules(),
      ...hostedBuild.headerRules,
      {
        source: INTER_NORMAL_LATIN_ASSET,
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        source: INTER_ITALIC_ASSET,
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: '/products/usage-dashboard',
        destination: '/products/controls-and-governance',
        permanent: true,
      },
      {
        source: '/usage-dashboard',
        destination: '/products/controls-and-governance',
        permanent: true,
      },
      {
        source: '/products/free-codex',
        destination: '/products/bring-your-own-subscription',
        permanent: true,
      },
      {
        source: '/products/pipelines',
        destination: '/products/workflows',
        permanent: true,
      },
      {
        source: '/pipelines',
        destination: '/products/workflows',
        permanent: true,
      },
      ...marketplaceRedirects(),
      ...retiredBillingRedirects(),
      ...storeShortLinkRedirects(WEB_BRANDS),
      {
        source: '/organization/:orgId/billing',
        destination: '/organization/:orgId/settings?tab=billing',
        permanent: false,
      },
      ...removedBlogRedirects.map(({ source, destination }) => ({
        source,
        destination,
        permanent: true,
      })),
    ];
  },
};

export default nextConfig;
