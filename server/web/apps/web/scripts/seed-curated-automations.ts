import { prisma } from '../src/lib/prisma';
import { seedCuratedAutomations } from '../src/lib/curated-automations/admin/seed-curated-automations';

async function main(): Promise<void> {
  const { seeded } = await seedCuratedAutomations();
  for (const key of seeded) {
    process.stdout.write(`curated Automation: ${key}\n`);
  }
  process.stdout.write(
    `curated_automations: seeded ${String(seeded.length)} Automation(s)\n`,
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
