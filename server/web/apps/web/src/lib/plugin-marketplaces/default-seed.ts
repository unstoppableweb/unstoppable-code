/**
 * Default cloud source registry: the SYSTEM marketplaces every brand sees.
 *
 * `docs/web-marketplace-seed-sources.md` is the source of truth for what each
 * seed includes, why the pinned commits and the OpenAI allowlist were chosen,
 * which upstream candidates were excluded, and the operator runbook (seed,
 * preview, revision-bound confirm). Update the doc in the same change as this
 * list.
 *
 * The Claude directory tracks its default branch and is pinned by each
 * confirmed sync. The two publisher skill catalogs are pinned to a reviewed
 * commit here instead, so a sync never picks up unreviewed upstream changes;
 * bump the `ref` deliberately and re-run the operator sync. A confirmed sync
 * keeps the display names below for SYSTEM rows rather than adopting the
 * upstream manifest name.
 *
 * Brand skills are not seeded from desktop artifacts here. Those templates
 * are rendered into `.cache/brand/*` at build time, so no stable server source
 * can flow through the existing curated admin services.
 */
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

/**
 * Reviewed `anthropics/skills` commit. Its own `.claude-plugin/marketplace.json`
 * groups the published skills into five plugins.
 */
export const ANTHROPIC_SKILLS_PINNED_REVISION =
  '8a1541c4a3ffa5a20a5a91de0dcf3f0bab1d1ef4';

/**
 * Anthropic plugins whose skills are Apache-2.0 at the pinned commit. The
 * `document-skills` bundle (docx, pdf, pptx, xlsx) is deliberately absent: its
 * LICENSE.txt is "All rights reserved" and forbids copying, retaining copies
 * outside Anthropic's services, and redistribution, which is exactly what the
 * ingest would do. See the seed-sources doc for the per-skill license record.
 */
export const ANTHROPIC_SKILLS_STARTER_SET: readonly string[] = [
  'example-skills',
  'claude-api',
  'academy-guide',
  'discernment-nudge',
];

/** Reviewed `openai/plugins` commit the allowlist below was vetted against. */
export const OPENAI_PLUGINS_PINNED_REVISION =
  '5fd93af4cd0c623e020d0cc7e9ce178b4ac1f70f';

/** Reviewed product set for web discovery and desktop installation.
 * Vendor sign-in requirements do not exclude a product from this catalog.
 * See the seed-sources document for remaining exclusions and operator review.
 */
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

/** Operator-only SYSTEM sync path; user mutation authorization stays closed. */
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
