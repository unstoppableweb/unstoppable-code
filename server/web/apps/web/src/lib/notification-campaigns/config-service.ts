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

async function resolveBrandId(brandKey: string): Promise<number | null> {
  const brand = await prisma.brand.findUnique({
    where: { key: brandKey },
    select: { id: true },
  });
  return brand?.id ?? null;
}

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
    logger.error('Stored campaign config failed validation; serving nothing', {
      brandKey,
      revision: row.revision,
      version: row.version,
    });
    return null;
  }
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

export async function publishCampaignConfig(
  brandKey: string,
  document: unknown,
): Promise<PublishCampaignConfigResult | null> {
  const parsed = parseServedCampaignConfig(document);
  if (parsed === null) return null;
  if (containsLiteralBrandName(parsed)) return null;

  const brandId = await resolveBrandId(brandKey);
  if (brandId === null) return null;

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
