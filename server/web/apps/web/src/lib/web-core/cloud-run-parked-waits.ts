import 'server-only';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import {
  CLOUD_HOST_REPLY_DEADLINE_MARGIN_MS,
  type CloudHostTurnRead,
  type CloudRunChatHostPorts,
} from './cloud-run-chat-host-actions';
import type { CloudHostPerson } from './cloud-run-host-actions';
import type { CloudRunSupervisorWaits } from './cloud-run-supervisor';
import {
  CLOUD_RUN_PARKED_WAIT_KEYS_MAX,
  wakeCloudRunSupervision,
} from './cloud-run-supervision-store';

const log = loggerFor('web-core/cloud-run-parked-waits');

const OPEN_WAITS_MAX = CLOUD_RUN_PARKED_WAIT_KEYS_MAX;

function answers(read: CloudHostTurnRead): boolean {
  switch (read.kind) {
    case 'missing':
    case 'unsupported':
      return true;
    case 'none':
    case 'pending':
      return false;
    case 'turn':
      return read.turn.status !== 'queued' && read.turn.status !== 'running';
  }
}

async function personOf(
  operationId: string,
  ports: Pick<CloudRunChatHostPorts, 'person'>,
): Promise<CloudHostPerson | null> {
  if (!isUuid(operationId)) return null;
  const run = await prisma.webCoreOperation.findUnique({
    where: { externalId: canonicalizeUuid(operationId) },
    select: { initiatorId: true },
  });
  return run === null ? null : ports.person(run.initiatorId);
}

export function cloudRunParkedWaits(
  ports: Pick<
    CloudRunChatHostPorts,
    'person' | 'turn' | 'taskItem' | 'pinWait'
  >,
): CloudRunSupervisorWaits {
  return {
    async parked(operationId, now, waitKeys) {
      const parked = await prisma.webCoreCloudRunHostWait.findMany({
        where: {
          operationId,
          ...(waitKeys.length === 0
            ? { answeredAt: null }
            : { requestKey: { in: [...waitKeys] } }),
        },
        select: {
          requestKey: true,
          projectId: true,
          taskId: true,
          chatId: true,
          messageId: true,
          turnId: true,
          replyDeadlineAt: true,
          stepDeadlineAt: true,
          answeredAt: true,
        },
        orderBy: { replyDeadlineAt: 'asc' },
        take: OPEN_WAITS_MAX,
      });
      if (parked.some((wait) => wait.answeredAt !== null))
        return { due: true, nextCheckAt: null };
      const open = parked;
      if (open.length === 0) return { due: true, nextCheckAt: null };
      const dueAt = (wait: (typeof open)[number]): Date =>
        wait.stepDeadlineAt === null
          ? wait.replyDeadlineAt
          : new Date(
              Math.min(
                wait.replyDeadlineAt.getTime(),
                wait.stepDeadlineAt.getTime() -
                  CLOUD_HOST_REPLY_DEADLINE_MARGIN_MS,
              ),
            );
      const nextCheckAt = open.reduce<Date | null>(
        (soonest, wait) =>
          soonest === null || dueAt(wait) < soonest ? dueAt(wait) : soonest,
        null,
      );
      if (open.some((wait) => dueAt(wait) <= now))
        return { due: true, nextCheckAt };
      const person = await personOf(operationId, ports);
      if (person === null) return { due: true, nextCheckAt };
      for (const wait of open) {
        const root = await ports.taskItem(person, wait.projectId, wait.taskId);
        if (root === null) return { due: true, nextCheckAt };
        const chat = {
          projectId: wait.projectId,
          taskId: root,
          chatId: wait.chatId,
        };
        const read = await ports.turn(
          person,
          chat,
          wait.turnId !== null
            ? { kind: 'turn', turnId: wait.turnId }
            : wait.messageId !== null
              ? { kind: 'message', id: wait.messageId }
              : { kind: 'current' },
        );
        if (
          wait.turnId === null &&
          read.kind === 'turn' &&
          read.turn.status !== 'queued' &&
          !(read.turn.status === 'cancelled' && !read.turn.started)
        )
          await ports.pinWait(operationId, wait.requestKey, read.turn.turnId);
        if (answers(read)) return { due: true, nextCheckAt };
      }
      return { due: false, nextCheckAt };
    },
  };
}

export async function wakeParkedCloudRunWaits(
  chatExternalId: string,
  now: Date = new Date(),
): Promise<number> {
  const runs = await prisma.webCoreCloudRunHostWait.findMany({
    where: { chatId: chatExternalId, answeredAt: null },
    select: { operationId: true },
    distinct: ['operationId'],
    take: OPEN_WAITS_MAX,
  });
  for (const { operationId } of runs) {
    try {
      await wakeCloudRunSupervision(operationId, now);
    } catch (error) {
      log.warn('cloud_run.parked_wait_wake_failed', {
        operationId,
        error,
      });
    }
  }
  return runs.length;
}
