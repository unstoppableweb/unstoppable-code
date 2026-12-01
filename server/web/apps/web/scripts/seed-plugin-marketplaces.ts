/** Operator entrypoint: upserts default SYSTEM marketplaces pending review. */
import { prisma } from '@/lib/prisma';
import { seedDefaultPluginMarketplaces } from '@/lib/plugin-marketplaces/default-seed';

async function main(): Promise<void> {
  const count = await seedDefaultPluginMarketplaces();
  process.stdout.write(
    `plugin_marketplaces: upserted ${String(count)} pending SYSTEM source(s)\n`,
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
