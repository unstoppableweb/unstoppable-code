import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { installWorkerProcessHandlers } from './shutdown';
import { main } from './transcript-export-worker';

// The `build:worker:transcript-export` bundle entry. The run itself lives in
// `transcript-export-worker.ts`, which the web scheduler imports without
// starting a run (CAN-7962).
const logger = loggerFor('transcript-export-worker');

installWorkerProcessHandlers(logger);
void (async () => {
  // The CronJob pod has no DATABASE_URL: build it, and load the encryption
  // keys, from the mounted secret files before Prisma initializes. The
  // scheduler does the same at boot.
  const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
  ensureDatabaseUrl(process.env, process.env.CANOPY_SECRET_FILES_DIR);
  await main();
})().catch(async (error) => {
  logger.error('Transcript export worker failed', safeErrorMeta(error));
  process.exitCode = 1;
  const { prisma } = await import('@/lib/prisma');
  await prisma.$disconnect();
});
