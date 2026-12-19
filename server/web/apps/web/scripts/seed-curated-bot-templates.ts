import { prisma } from '../src/lib/prisma';
import { seedCuratedBotTemplates } from '../src/lib/curated-bot-templates/seed-curated-bot-templates';

/** Usage: seed-curated-bot-templates.ts [brand-key ...] */
async function main(): Promise<void> {
  const { created, kept } = await seedCuratedBotTemplates(
    process.argv.slice(2),
  );
  for (const key of created) process.stdout.write(`created: ${key}\n`);
  for (const key of kept) process.stdout.write(`kept as is: ${key}\n`);
  process.stdout.write(
    `curated_bot_templates: created ${String(created.length)}, kept ${String(kept.length)}\n`,
  );
}

void main()
  .catch((error: unknown) => {
    const message =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
