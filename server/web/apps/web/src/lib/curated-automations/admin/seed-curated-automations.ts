import type { Prisma } from '../../../../generated/client';
import { prisma } from '@/lib/prisma';
import { validateCuratedAutomation } from '../validate-curated-automation';
import {
  CURATED_AUTOMATION_SEEDS,
  type CuratedAutomationSeed,
} from './curated-automation-seeds';

function inputJson(value: unknown): Prisma.InputJsonValue {
  const normalized: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return normalized;
}

async function seedOne(
  tx: Prisma.TransactionClient,
  seed: CuratedAutomationSeed,
): Promise<void> {
  const brandKeys = seed.brands ?? [];
  const brands = await tx.brand.findMany({
    where: { key: { in: brandKeys } },
    select: { id: true, key: true },
  });
  if (brands.length !== brandKeys.length) {
    const found = new Set(brands.map((brand) => brand.key));
    const missing = brandKeys.filter((key) => !found.has(key));
    throw new Error(
      `Unknown curated Automation brand(s): ${missing.join(', ')}`,
    );
  }
  const metadata = await validateCuratedAutomation(seed.automation, {
    findCuratedPipeline: (key) =>
      tx.curatedPipeline.findUnique({
        where: { key },
        select: { id: true, key: true },
      }),
  });
  const data = {
    rawAutomation: inputJson(metadata.automation),
    name: metadata.name,
    shortDescription: metadata.shortDescription,
    icon: metadata.icon,
    triggerKind: metadata.triggerKind,
    cronExpression: metadata.cronExpression,
    actionType: metadata.actionType,
    pipelineSource: metadata.pipelineSource,
    pluginCount: metadata.pluginCount,
    contentHash: metadata.contentHash,
    contentSizeBytes: metadata.contentSizeBytes,
    categories: seed.categories ?? [],
    popular: seed.popular ?? false,
    sortOrder: seed.sortOrder ?? 0,
    active: brandKeys.length > 0,
    authorName: seed.authorName ?? null,
    authorUrl: seed.authorUrl ?? null,
    docsUrl: seed.docsUrl ?? null,
    source: 'canopy-seed',
    sourceId: seed.key,
    internalNotes: seed.internalNotes ?? null,
    referencedCuratedPipeline:
      metadata.referencedCuratedPipelineId === null
        ? { disconnect: true }
        : { connect: { id: metadata.referencedCuratedPipelineId } },
    brands: {
      deleteMany: {},
      create: brands.map((brand) => ({ brandId: brand.id, active: null })),
    },
  } satisfies Prisma.CuratedAutomationUpdateInput;
  await tx.curatedAutomation.upsert({
    where: { key: seed.key },
    create: {
      key: seed.key,
      rawAutomation: inputJson(metadata.automation),
      name: metadata.name,
      shortDescription: metadata.shortDescription,
      icon: metadata.icon,
      triggerKind: metadata.triggerKind,
      cronExpression: metadata.cronExpression,
      actionType: metadata.actionType,
      pipelineSource: metadata.pipelineSource,
      pluginCount: metadata.pluginCount,
      contentHash: metadata.contentHash,
      contentSizeBytes: metadata.contentSizeBytes,
      categories: seed.categories ?? [],
      popular: seed.popular ?? false,
      sortOrder: seed.sortOrder ?? 0,
      active: brandKeys.length > 0,
      authorName: seed.authorName ?? null,
      authorUrl: seed.authorUrl ?? null,
      docsUrl: seed.docsUrl ?? null,
      source: 'canopy-seed',
      sourceId: seed.key,
      internalNotes: seed.internalNotes ?? null,
      ...(metadata.referencedCuratedPipelineId === null
        ? {}
        : {
            referencedCuratedPipeline: {
              connect: { id: metadata.referencedCuratedPipelineId },
            },
          }),
      brands: {
        create: brands.map((brand) => ({ brandId: brand.id, active: null })),
      },
    },
    update: data,
  });
}

export async function seedCuratedAutomations(): Promise<{ seeded: string[] }> {
  const seeded: string[] = [];
  for (const seed of CURATED_AUTOMATION_SEEDS) {
    await prisma.$transaction((tx) => seedOne(tx, seed));
    seeded.push(seed.key);
  }
  return { seeded };
}
