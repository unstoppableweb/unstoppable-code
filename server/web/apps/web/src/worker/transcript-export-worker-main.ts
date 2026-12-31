import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { installWorkerProcessHandlers } from './shutdown';
import { main } from './transcript-export-worker';

const logger = loggerFor('transcript-export-worker');

installWorkerProcessHandlers(logger);
void (async () => {
  const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
  ensureDatabaseUrl(process.env, process.env.CANOPY_SECRET_FILES_DIR);
  await main();
})().catch(async (error) => {
  logger.error('Transcript export worker failed', safeErrorMeta(error));
  process.exitCode = 1;
  const { prisma } = await import('@/lib/prisma');
  await prisma.$disconnect();
});
