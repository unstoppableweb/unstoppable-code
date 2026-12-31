import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { installWorkerProcessHandlers } from './shutdown';
import { main } from './transcript-archiver';

const logger = loggerFor('transcript-archiver');

installWorkerProcessHandlers(logger);
void main().catch(async (error) => {
  logger.error('Transcript archiver failed', safeErrorMeta(error));
  process.exitCode = 1;
  const { prisma } = await import('@/lib/prisma');
  await prisma.$disconnect();
});
