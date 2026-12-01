import type { Prisma } from '../../../generated/client';
import {
  NOTIFICATION_CAMPAIGN_CONFIG_VERSION,
  parseServedCampaignConfig,
  type ServedCampaignConfig,
} from '@canopy/protocol/notification-campaigns';
import { WEB_BRANDS } from '@canopy/brand/web';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('notification-campaign-config');

/**
 * Read/publish the hub-authored campaign config document.
 *
 * The stored document is re-validated on read through the same parser desktop
 * uses. That is deliberate belt-and-braces: the column is `Json`, so nothing
 * at the database layer stops a hand-edited or partially-migrated row, and
 * serving a malformed document would push desktop onto its fallback for a
 * reason no one could see. Failing here instead makes it a server-side log.
 */

/**
 * Reject copy carrying a literal product name.
 *
 * User-visible product names must come from the brand runtime — a served
 * literal ships the wrong name on every other brand's build, which the
 * branding rules forbid. `{appName}` is the supported way to say it, and the
 * parser already rejects any other token, so this is the remaining hole.
 */
function containsLiteralBrandName(config: ServedCampaignConfig): boolean {
  const names = WEB_BRANDS.map((brand) => brand.displayName.toLowerCase());
  for (const campaign of config.campaigns) {
    for (const variant of Object.values(campaign.variants)) {
      const copy = `${variant.title} ${variant.body}`.toLowerCase();
      if (names.some((name) => copy.includes(name))) return true;
    }
  }
  return false;
}

/**
 * Resolve the brand pack key (`brand.id` on `WebBrandRuntime`, e.g. `canopy`)
 * to the numeric row id. Matches how the curated catalog takes an external
 * brand key rather than leaking the database id into route handlers.
 */
async function resolveBrandId(brandKey: string): Promise<number | null> {
  const brand = await prisma.brand.findUnique({
    where: { key: brandKey },
    select: { id: true },
  });
  return brand?.id ?? null;
}

/** Returns the published document, or `null` when there is none to serve. */
export async function getPublishedCampaignConfig(
  brandKey: string,
): Promise<ServedCampaignConfig | null> {
  const brandId = await resolveBrandId(brandKey);
  if (brandId === null) return null;

  const row = await prisma.notificationCampaignConfig.findUnique({
    where: { brandId },
  });
  if (row === null || row.publishedAt === null) return null;

  const parsed = parseServedCampaignConfig(row.config);
  if (parsed === null) {
    // Do not serve it. Desktop would reject it anyway, but silently — this is
    // the only place the authoring mistake is attributable.
    logger.error('Stored campaign config failed validation; serving nothing', {
      brandKey,
      revision: row.revision,
      version: row.version,
    });
    return null;
  }
  // The brand check runs on the read path too. Re-validation exists precisely
  // because the column is `Json` and a hand-edited row bypasses publish --
  // and a literal product name is exactly the kind of edit that would.
  if (containsLiteralBrandName(parsed)) {
    logger.error('Stored campaign config carries a literal product name', {
      brandKey,
      revision: row.revision,
    });
    return null;
  }
  return parsed;
}

export interface PublishCampaignConfigResult {
  revision: string;
  publishedAt: Date;
}

/**
 * Validate and upsert the document for a brand. Rejects anything the desktop
 * parser would reject, so an unpublishable document cannot reach the table in
 * the first place.
 *
 * `brandId` is unique, so this is an atomic upsert rather than a
 * read-modify-write two concurrent publishes could interleave on.
 */
export async function publishCampaignConfig(
  brandKey: string,
  document: unknown,
): Promise<PublishCampaignConfigResult | null> {
  const parsed = parseServedCampaignConfig(document);
  if (parsed === null) return null;
  if (containsLiteralBrandName(parsed)) return null;

  const brandId = await resolveBrandId(brandKey);
  if (brandId === null) return null;

  // Annotated rather than cast: the parsed document is structurally JSON, but
  // Prisma needs to be told so, and CLAUDE.md forbids `as` to force it.
  const config: Prisma.InputJsonValue = {
    version: parsed.version,
    revision: parsed.revision,
    campaigns: parsed.campaigns,
  };
  const publishedAt = new Date();
  await prisma.notificationCampaignConfig.upsert({
    where: { brandId },
    create: {
      brandId,
      version: NOTIFICATION_CAMPAIGN_CONFIG_VERSION,
      revision: parsed.revision,
      config,
      publishedAt,
    },
    update: {
      version: NOTIFICATION_CAMPAIGN_CONFIG_VERSION,
      revision: parsed.revision,
      config,
      publishedAt,
    },
  });
  return { revision: parsed.revision, publishedAt };
}
