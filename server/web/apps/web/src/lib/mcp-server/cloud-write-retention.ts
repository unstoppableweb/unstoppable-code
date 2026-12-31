import { prisma } from '@/lib/prisma';

type CloudWriteRetentionDb = {
  [
    Model in
      | 'agentConnectionTaskAdmission'
      | 'agentConnectionCallWindow'
      | 'agentCloudWriteReceipt'
  ]: Pick<(typeof prisma)[Model], 'deleteMany'>;
};

const TASK_ADMISSION_RETENTION_MS = 2 * 60 * 60 * 1000;
const CALL_WINDOW_RETENTION_MS = 10 * 60 * 1000;
const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export async function purgeExpiredCloudWriteStorage(
  db: CloudWriteRetentionDb = prisma,
  now = new Date(),
): Promise<{
  taskAdmissions: number;
  callWindows: number;
  cloudWriteReceipts: number;
}> {
  const taskAdmissions = await db.agentConnectionTaskAdmission.deleteMany({
    where: {
      createdAt: {
        lte: new Date(now.getTime() - TASK_ADMISSION_RETENTION_MS),
      },
    },
  });
  const callWindows = await db.agentConnectionCallWindow.deleteMany({
    where: {
      windowStart: {
        lte: new Date(now.getTime() - CALL_WINDOW_RETENTION_MS),
      },
    },
  });
  const cloudWriteReceipts = await db.agentCloudWriteReceipt.deleteMany({
    where: {
      createdAt: { lte: new Date(now.getTime() - RECEIPT_RETENTION_MS) },
    },
  });
  return {
    taskAdmissions: taskAdmissions.count,
    callWindows: callWindows.count,
    cloudWriteReceipts: cloudWriteReceipts.count,
  };
}
