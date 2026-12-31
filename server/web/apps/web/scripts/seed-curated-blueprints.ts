import { prisma } from '../src/lib/prisma';
import { seedCuratedBlueprints } from '../src/lib/workspace-templates/admin/seed-curated-blueprints';

async function main(): Promise<void> {
  const { seeded } = await seedCuratedBlueprints();
  for (const name of seeded) {
    process.stdout.write(`curated Blueprint: ${name}\n`);
  }
  process.stdout.write(
    `workspace_template_shares: seeded ${String(seeded.length)} curated Blueprint(s)\n`,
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
