import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { installWorkerProcessHandlers } from './shutdown';
import { main } from './transcript-archiver';

// The `build:worker:archive` bundle entry. The run itself lives in
// `transcript-archiver.ts`, which the web scheduler imports without starting
// a run (CAN-7962).
const logger = loggerFor('transcript-archiver');

installWorkerProcessHandlers(logger);
void main().catch(async (error) => {
  logger.error('Transcript archiver failed', safeErrorMeta(error));
  process.exitCode = 1;
  const { prisma } = await import('@/lib/prisma');
  await prisma.$disconnect();
});
