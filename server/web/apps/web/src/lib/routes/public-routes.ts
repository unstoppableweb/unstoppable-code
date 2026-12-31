import {
  MARKETPLACE_PUBLIC_SHARE_PREFIXES,
  LEGACY_BLUEPRINT_SHARE_PATH_PREFIX,
  LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX,
  LEGACY_PORTAL_BOT_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_AGENT_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_AUTOMATION_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_COLLECTION_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_PIPELINE_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_PLUGIN_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_SKILL_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
  LEGACY_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
  LEGACY_SKILL_SHARE_PATH_PREFIX,
  DIGEST_SHARE_PATH_PREFIX,
  SHARED_CONTAINER_LINK_PATH_PREFIX,
  LIVE_COLLABORATION_JOIN_PATH_PREFIX,
} from '@canopy/protocol';
import { REMOTE_CONTROL_PAIRING_PATH } from '@canopy/protocol/remote-control/pairing-link';
import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import {
  UNSTOPPABLE_FLAT_PRODUCT_SLUGS,
  UNSTOPPABLE_PRODUCT_SLUGS,
} from '@/content/unstoppable-product-slugs';
import { isSafeReturnPath } from '@/lib/safe-return-path';
import {
  MARKETPLACE_TABS,
  marketplaceListPath,
} from '@/lib/marketplace/marketplace-params';

const MARKETPLACE_LIST_PATHS = new Set([
  ...MARKETPLACE_TABS.map((tab) => marketplaceListPath(tab)),
  LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX,
]);
const MARKETPLACE_SHARE_PREFIXES = [
  ...Object.values(MARKETPLACE_PUBLIC_SHARE_PREFIXES),
  LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX,
  LEGACY_PORTAL_BOT_SHARE_PATH_PREFIX,
].map((prefix) => `${prefix}/`);

export function isPublicMarketplacePath(rawPath: string): boolean {
  if (!isSafeReturnPath(rawPath)) return false;
  const pathname = rawPath.split(/[?#]/, 1)[0]!.replace(/\/$/, '');
  if (
    pathname === '/portal' ||
    pathname === '/portal/plugins' ||
    MARKETPLACE_LIST_PATHS.has(pathname)
  )
    return true;
  if (
    MARKETPLACE_SHARE_PREFIXES.some(
      (prefix) =>
        pathname.startsWith(prefix) &&
        /^[^/]+$/.test(pathname.slice(prefix.length)),
    )
  )
    return true;
  return /^\/portal\/plugins\/marketplace\/[^/]+\/[^/]+$/.test(pathname);
}

const SHARED_ARTIFACT_SHARE_PATH_PREFIX = sharedArtifactSharePath('').replace(
  /\/$/,
  '',
);

export const PUBLIC_SHARE_LANDER_PATTERN = new RegExp(
  `^(?:${[
    LEGACY_PUBLIC_SKILL_SHARE_PATH_PREFIX,
    LEGACY_SKILL_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_PIPELINE_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_PLUGIN_SHARE_PATH_PREFIX,
    DIGEST_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_AGENT_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_AUTOMATION_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_COLLECTION_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
    LEGACY_BLUEPRINT_SHARE_PATH_PREFIX,
    LEGACY_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
    SHARED_CONTAINER_LINK_PATH_PREFIX,
    LIVE_COLLABORATION_JOIN_PATH_PREFIX,
    SHARED_ARTIFACT_SHARE_PATH_PREFIX,
  ]
    .map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})/[^/]+$`,
);

const SITE_PAGE_SEGMENT =
  '(?!(?:\\.|%2[eE])+(?:/|$))(?:[^/%]|%(?!2[fF]|5[cC])[0-9a-fA-F]{2})+';

export const PUBLIC_SHARED_ARTIFACT_SITE_PAGE_PATTERN = new RegExp(
  `^(?=[\\s\\S]{0,2048}$)${SHARED_ARTIFACT_SHARE_PATH_PREFIX.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&',
  )}/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?:/${SITE_PAGE_SEGMENT}){0,15}/(?=[^/]*\\.html$)${SITE_PAGE_SEGMENT}$`,
);

export const PUBLIC_BLOG_PATTERN = /^\/blog\/.+$/;
export const PUBLIC_SUPPORT_PATTERN = /^\/support\/.+$/;

export const PUBLIC_SMART_LINK_PATTERN = /^\/go\/[^/]+$/;

export const PUBLIC_INVITE_LANDER_PATTERN = /^\/invite\/[^/]+$/;

export const PUBLIC_EXACT_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/share',
  '/code',
  '/work',
  '/about',
  '/terms',
  '/privacy',
  '/download',
  '/download/started',
  '/changelog',
  '/blog',
  '/support',
  '/digests/unsubscribe',
  '/installed-updates/unsubscribe',
  REMOTE_CONTROL_PAIRING_PATH,
  '/slack',
  ...UNSTOPPABLE_FLAT_PRODUCT_SLUGS.map((slug) => `/${slug}`),
  ...UNSTOPPABLE_PRODUCT_SLUGS.map((slug) => `/products/${slug}`),
]);
