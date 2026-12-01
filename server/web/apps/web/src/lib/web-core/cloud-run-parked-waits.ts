// ---------------------------------------------------------------------------
// A parked cloud run's waits (CAN-6857, plan CP-32). When a run's only
// running work has been `wait-for-agent-reply` steps for a while, the run
// supervisor checkpoints it and gives its sandbox back (`park`). The waits
// stay recorded in `web_core_cloud_run_host_waits`; this reads whether one
// is due (the turn it waits on settled, or its reply deadline passed), so
// the supervisor resumes the run on a new incarnation, where each wait asks
// again and answers from the same record. A chat's turn end wakes the runs
// parked on that chat (`wakeParkedCloudRunWaits`), so a reply never waits
// for the parked run's slow timer.
// ---------------------------------------------------------------------------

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

/** Waits one run reads at most per look: every wait it can park on. */
const OPEN_WAITS_MAX = CLOUD_RUN_PARKED_WAIT_KEYS_MAX;

/** Whether a turn read means the wait would answer now. */
function answers(read: CloudHostTurnRead): boolean {
  switch (read.kind) {
    // The chat is gone or can't be waited on: the wait answers that.
    case 'missing':
    case 'unsupported':
      return true;
    // A wait on the current turn with none answers `none`; a message not
    // (yet) in the chat waits on.
    case 'none':
    case 'pending':
      return false;
    case 'turn':
      return read.turn.status !== 'queued' && read.turn.status !== 'running';
  }
}

/** The run's person, by its recorded initiator. */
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

/**
 * The supervisor's view of a parked run's waits, over the wait records and
 * the run person's chats, read as the steps read them.
 */
export function cloudRunParkedWaits(
  ports: Pick<
    CloudRunChatHostPorts,
    'person' | 'turn' | 'taskItem' | 'pinWait'
  >,
): CloudRunSupervisorWaits {
  return {
    async parked(operationId, now, waitKeys) {
      // Only the waits the run was parked on: a record a failed or
      // withdrawn step left open never wakes it.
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
      // A wait it parked on that answered meanwhile (its step was withdrawn
      // as the run parked, so the answer never reached the runner) is due:
      // the resumed step replays that answer.
      if (parked.some((wait) => wait.answeredAt !== null))
        return { due: true, nextCheckAt: null };
      const open = parked;
      // A parked run with no open wait has nothing to wait for: resume it,
      // so it never stays parked on a wait that already answered.
      if (open.length === 0) return { due: true, nextCheckAt: null };
      // Each wait is due by its reply deadline, or by the step deadline its
      // first request carried, as the step answers ahead of it.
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
      // Without its person no step can be answered either; the resumed
      // wait answers that.
      if (person === null) return { due: true, nextCheckAt };
      for (const wait of open) {
        // Read as the step reads it: under its task's root chat, the id the
        // cloud names a task by (a worktree's differs from its task id).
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
        // A wait not yet bound binds the first turn that runs, as the step
        // does, so a later turn never answers it.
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

/**
 * Wakes the supervision of every run with an open wait on the chat, once a
 * turn of it ended. A run that isn't parked only looks again sooner.
 */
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
      // The parked run's own timer still finds the settled turn.
      log.warn('cloud_run.parked_wait_wake_failed', {
        operationId,
        error,
      });
    }
  }
  return runs.length;
}
