/**
 * CAN-6594 operator seed. Preview (including the real hash/tree cascade) rolls
 * back by default. Pass --apply to commit. No deployment/startup hook runs it.
 *
 * DATABASE_URL=... pnpm --filter @canopy/web exec tsx scripts/seed-curated-plugin-publishers.ts [--apply]
 *
 * Provenance: installed SOURCE.md files pin wshobson/agents@a30778f and
 * anthropics/skills@41bbe19. Unslop derives from poteto/plugins/pstack (MIT).
 * Short answers declares original Canopy content. Deep research is omitted
 * because its installed content does not establish authorship.
 */
import { prisma } from '@/lib/prisma';
import {
  lockCuratedPluginProjectionCatalog,
  recomputeCuratedPluginHashes,
} from '@/lib/curated-plugins/admin/hash-cascade';
import type { Prisma } from '../generated/client';

const hobson = {
  authorName: 'Seth Hobson',
  authorUrl: 'https://github.com/wshobson',
  logoUrl: 'https://github.com/wshobson.png',
};
const anthropic = {
  authorName: 'Anthropic',
  authorUrl: 'https://github.com/anthropics',
  logoUrl: 'https://github.com/anthropics.png',
};
const publishers = [
  { key: 'web-research', ...hobson },
  { key: 'avoid-ai-writing', ...hobson },
  { key: 'seo-content-creation', ...hobson },
  { key: 'ui-design', ...hobson },
  { key: 'doc-coauthoring', ...anthropic },
  { key: 'frontend-design', ...anthropic },
  {
    key: 'unslop',
    authorName: 'Lauren Tan',
    authorUrl: 'https://github.com/poteto',
    logoUrl: 'https://github.com/poteto.png',
  },
  {
    key: 'short-answers',
    authorName: 'Unstoppable Domains',
    authorUrl: 'https://unstoppabledomains.com',
    logoUrl: 'https://github.com/unstoppabledomains.png',
  },
];

export async function seedCuratedPluginPublishers(
  tx: Prisma.TransactionClient,
): Promise<string[]> {
  // Use the admin writers' catalog-before-row lock order. Read metadata only
  // after taking the lock, so a concurrent curator edit is never overwritten.
  await lockCuratedPluginProjectionCatalog(tx);
  const rows = await tx.curatedPlugin.findMany({
    where: { key: { in: publishers.map((publisher) => publisher.key) } },
    select: {
      id: true,
      key: true,
      authorName: true,
      authorUrl: true,
      logoUrl: true,
    },
    orderBy: { id: 'asc' },
  });
  const changed: string[] = [];
  for (const publisher of publishers) {
    const row = rows.find((candidate) => candidate.key === publisher.key);
    if (!row) continue;
    const conflict =
      (row.authorName !== null && row.authorName !== publisher.authorName) ||
      (row.authorUrl !== null && row.authorUrl !== publisher.authorUrl) ||
      (row.logoUrl !== null && row.logoUrl !== publisher.logoUrl);
    if (conflict) {
      throw new Error(
        `Curated publisher conflicts with existing metadata: ${row.key}`,
      );
    }
    if (
      row.authorName === publisher.authorName &&
      row.authorUrl === publisher.authorUrl &&
      row.logoUrl === publisher.logoUrl
    )
      continue;
    await tx.curatedPlugin.update({
      where: { id: row.id },
      data: {
        authorName: publisher.authorName,
        authorUrl: publisher.authorUrl,
        logoUrl: publisher.logoUrl,
      },
    });
    await recomputeCuratedPluginHashes(tx, [row.id], {
      refreshDependentProjections: false,
    });
    changed.push(row.key);
  }
  return changed;
}

class SeedPreview extends Error {
  constructor(readonly keys: string[]) {
    super('Publisher seed preview rolled back');
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--apply'))
    throw new Error('Usage: seed-curated-plugin-publishers.ts [--apply]');
  const apply = args.includes('--apply');
  let changed: string[];
  try {
    changed = await prisma.$transaction(
      async (tx) => {
        const keys = await seedCuratedPluginPublishers(tx);
        if (!apply) throw new SeedPreview(keys);
        return keys;
      },
      { timeout: 60_000 },
    );
  } catch (error) {
    if (!(error instanceof SeedPreview)) throw error;
    changed = error.keys;
  }
  process.stdout.write(
    `${apply ? 'Applied' : 'Preview (rolled back)'}: ${changed.join(', ') || 'no changes'}\n`,
  );
}

if (process.env.NODE_ENV !== 'test') {
  void main()
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
