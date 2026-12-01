/**
 * Operator entrypoint: upserts the curated Blueprints and marks them curated.
 *
 * Runs automatically after `prisma migrate deploy` in the migration job, so
 * editing a document in `src/lib/workspace-templates/admin/curated-blueprints.ts`
 * ships it. `MIGRATE_STEPS` in `apps/web/docker/migrate-steps.mjs` is the source
 * of truth for how the job invokes this file; `migrate.mjs` runs those steps.
 * Kept as a standalone entrypoint too, for a local database or a one-off rerun.
 *
 * The migration image runs the esbuild bundle from `apps/web/dist`. Its build
 * uses `apps/web/tsconfig.json`; an import outside the Dockerfile's copied
 * source closure fails the image build before any migration Job can start.
 *
 * Needs `DATABASE_URL` and nothing else.
 */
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
