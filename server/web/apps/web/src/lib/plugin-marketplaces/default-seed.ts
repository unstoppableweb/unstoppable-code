import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import type { MarketplaceSourceSpec } from './source-spec';
import {
  syncPluginMarketplaceInDb,
  type MarketplaceSyncRequest,
  type MarketplaceSyncResult,
} from './sync-service';

export interface DefaultMarketplaceSeed {
  systemKey: string;
  displayName: string;
  source: MarketplaceSourceSpec;
}

export const ANTHROPIC_SKILLS_PINNED_REVISION =
  '8a1541c4a3ffa5a20a5a91de0dcf3f0bab1d1ef4';

export const ANTHROPIC_SKILLS_STARTER_SET: readonly string[] = [
  'example-skills',
  'claude-api',
  'academy-guide',
  'discernment-nudge',
];

export const OPENAI_PLUGINS_PINNED_REVISION =
  '5fd93af4cd0c623e020d0cc7e9ce178b4ac1f70f';

export const OPENAI_PLUGINS_STARTER_SET: readonly string[] = [
  'build-web-data-visualization',
  'game-studio',
  'airtable',
  'atlassian-rovo',
  'canva',
  'clickup',
  'cloudflare',
  'codex-security',
  'datadog',
  'dropbox',
  'figma',
  'github',
  'gmail',
  'google-calendar',
  'google-drive',
  'granola',
  'linear',
  'mixpanel-headless',
  'notion',
  'openai-ads-conversions',
  'openai-developers',
  'outlook-calendar',
  'outlook-email',
  'posthog',
  'sentry',
  'sharepoint',
  'shopify',
  'slack',
  'stripe',
  'supabase',
  'teams',
  'twilio-developer-kit',
  'vercel',
  'zoom',
  'zotero',
];

export const DEFAULT_PLUGIN_MARKETPLACE_SEEDS: readonly DefaultMarketplaceSeed[] =
  [
    {
      systemKey: 'claude-plugins-official',
      displayName: 'Claude official',
      source: {
        type: 'github',
        owner: 'anthropics',
        repo: 'claude-plugins-official',
      },
    },
    {
      systemKey: 'anthropic-skills',
      displayName: 'Anthropic skills',
      source: {
        type: 'github',
        owner: 'anthropics',
        repo: 'skills',
        ref: ANTHROPIC_SKILLS_PINNED_REVISION,
        plugins: [...ANTHROPIC_SKILLS_STARTER_SET],
      },
    },
    {
      systemKey: 'openai-plugins',
      displayName: 'OpenAI plugins',
      source: {
        type: 'github',
        owner: 'openai',
        repo: 'plugins',
        ref: OPENAI_PLUGINS_PINNED_REVISION,
        plugins: [...OPENAI_PLUGINS_STARTER_SET],
      },
    },
  ];

export interface DefaultMarketplaceSeedStore {
  upsertSystemMarketplace(seed: DefaultMarketplaceSeed): Promise<number>;
}

export interface SystemMarketplaceSyncStore {
  findSystemMarketplaceId(systemKey: string): Promise<number | null>;
  syncMarketplace(
    id: number,
    request: MarketplaceSyncRequest,
  ): Promise<MarketplaceSyncResult>;
}

function inputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value));
}

export function prismaDefaultMarketplaceSeedStore(): DefaultMarketplaceSeedStore {
  return {
    upsertSystemMarketplace(seed) {
      return prisma.$transaction(async (tx) => {
        const marketplace = await tx.pluginMarketplace.upsert({
          where: { systemKey: seed.systemKey },
          update: {
            displayName: seed.displayName,
            sourceSpec: inputJson(seed.source),
          },
          create: {
            systemKey: seed.systemKey,
            displayName: seed.displayName,
            sourceSpec: inputJson(seed.source),
            ownerType: 'SYSTEM',
            syncStatus: 'PENDING',
          },
          select: { id: true },
        });
        const brands = await tx.brand.findMany({ select: { id: true } });
        if (brands.length > 0) {
          await tx.pluginMarketplaceBrand.createMany({
            data: brands.map((brand) => ({
              marketplaceId: marketplace.id,
              brandId: brand.id,
              active: null,
            })),
            skipDuplicates: true,
          });
        }
        return marketplace.id;
      });
    },
  };
}

export async function seedDefaultPluginMarketplaces(
  store: DefaultMarketplaceSeedStore = prismaDefaultMarketplaceSeedStore(),
): Promise<number> {
  for (const seed of DEFAULT_PLUGIN_MARKETPLACE_SEEDS) {
    await store.upsertSystemMarketplace(seed);
  }
  return DEFAULT_PLUGIN_MARKETPLACE_SEEDS.length;
}

function prismaSystemMarketplaceSyncStore(): SystemMarketplaceSyncStore {
  return {
    async findSystemMarketplaceId(systemKey) {
      const row = await prisma.pluginMarketplace.findFirst({
        where: { systemKey, ownerType: 'SYSTEM' },
        select: { id: true },
      });
      return row?.id ?? null;
    },
    syncMarketplace(id, request) {
      return syncPluginMarketplaceInDb(id, request, {
        requireConfirmation: true,
      });
    },
  };
}

export async function syncSystemPluginMarketplace(
  systemKey: string,
  request: MarketplaceSyncRequest,
  store: SystemMarketplaceSyncStore = prismaSystemMarketplaceSyncStore(),
): Promise<MarketplaceSyncResult> {
  const id = await store.findSystemMarketplaceId(systemKey);
  if (id === null) {
    throw new Error(`SYSTEM plugin marketplace "${systemKey}" was not found`);
  }
  return store.syncMarketplace(id, request);
}
