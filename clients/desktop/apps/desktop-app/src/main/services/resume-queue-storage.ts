import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_RESUME_QUEUE_MAX_ERROR,
  CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
} from '@canopy/protocol/canopy-core';
import type { ResumeQueueSnapshot } from '@canopy/desktop-shared/types';
import {
  sendResumeQueueCall,
  type ResumeQueueDaemonEnqueueParams,
} from '../canopy-runtime/daemon-resume-queue-route';

/*
 * The resume queue storage client (CAN-9909, CAN-4708, CAN-9908). Core-daemon
 * is the single writer of `<data>/resume-queue.json` on macOS, Linux and
 * Windows; Electron main sends every load, save, snapshot read, and enqueue
 * through `core.agent.usageLimit.resumeQueue.{load,save,get,enqueue}` and
 * never touches the file. Corrupt or unsupported state rejects with the same
 * message so the queue pauses without discarding saved intent. A daemon outage
 * fails closed, typed, with no local file fallback.
 */

function isUnreadableError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.agent.usageLimit.unreadable'
  );
}

function isQueueFullError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.agent.usageLimit.queueFull'
  );
}

/** Bound error strings and suppression tombstones to the wire schema before sending. */
function wireSnapshot(snapshot: ResumeQueueSnapshot): ResumeQueueSnapshot {
  return {
    ...snapshot,
    ...(snapshot.error !== undefined && {
      error: snapshot.error.slice(0, CORE_AGENT_RESUME_QUEUE_MAX_ERROR),
    }),
    ...(snapshot.suppressedAutomaticResumes !== undefined && {
      suppressedAutomaticResumes: snapshot.suppressedAutomaticResumes.slice(
        -CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
      ),
    }),
    entries: snapshot.entries.map((entry) => ({
      ...entry,
      ...(entry.error !== undefined && {
        error: entry.error.slice(0, CORE_AGENT_RESUME_QUEUE_MAX_ERROR),
      }),
    })),
  };
}

function unreadableError(cause: unknown): Error {
  const failure = new Error('Resume queue state is unsupported or corrupt.');
  Object.assign(failure, { cause });
  return failure;
}

export async function loadResumeQueueFromDaemon(): Promise<ResumeQueueSnapshot | null> {
  try {
    const raw = await sendResumeQueueCall({
      operation: 'core.agent.usageLimit.resumeQueue.load',
      params: {},
    });
    const parsed =
      CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
        'core.agent.usageLimit.resumeQueue.load'
      ].result.parse(raw);
    return parsed.snapshot;
  } catch (error) {
    if (isUnreadableError(error)) throw unreadableError(error);
    throw error;
  }
}

export async function saveResumeQueueToDaemon(
  snapshot: ResumeQueueSnapshot,
): Promise<void> {
  const raw = await sendResumeQueueCall({
    operation: 'core.agent.usageLimit.resumeQueue.save',
    params: { snapshot: wireSnapshot(snapshot) },
  });
  CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
    'core.agent.usageLimit.resumeQueue.save'
  ].result.parse(raw);
}

export async function getResumeQueueFromDaemon(): Promise<ResumeQueueSnapshot> {
  try {
    const raw = await sendResumeQueueCall({
      operation: 'core.agent.usageLimit.resumeQueue.get',
      params: {},
    });
    const parsed =
      CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
        'core.agent.usageLimit.resumeQueue.get'
      ].result.parse(raw);
    return parsed.snapshot;
  } catch (error) {
    if (isUnreadableError(error)) throw unreadableError(error);
    throw error;
  }
}

export async function enqueueResumeQueueOnDaemon(
  params: ResumeQueueDaemonEnqueueParams,
): Promise<{
  readonly snapshot: ResumeQueueSnapshot;
  readonly changed: boolean;
}> {
  try {
    const raw = await sendResumeQueueCall({
      operation: 'core.agent.usageLimit.resumeQueue.enqueue',
      params,
    });
    return CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
      'core.agent.usageLimit.resumeQueue.enqueue'
    ].result.parse(raw);
  } catch (error) {
    if (isUnreadableError(error)) throw unreadableError(error);
    if (isQueueFullError(error)) {
      const failure = new Error(
        'The resume queue is full. Finish or stop the current queue first.',
      );
      Object.assign(failure, { cause: error });
      throw failure;
    }
    throw error;
  }
}

/** Daemon-backed queue persistence. Never reads or writes files in Electron main. */
export class ResumeQueueStorage {
  load(): Promise<ResumeQueueSnapshot | null> {
    return loadResumeQueueFromDaemon();
  }

  save(snapshot: ResumeQueueSnapshot): Promise<void> {
    return saveResumeQueueToDaemon(snapshot);
  }

  get(): Promise<ResumeQueueSnapshot> {
    return getResumeQueueFromDaemon();
  }

  enqueue(params: ResumeQueueDaemonEnqueueParams): Promise<{
    readonly snapshot: ResumeQueueSnapshot;
    readonly changed: boolean;
  }> {
    return enqueueResumeQueueOnDaemon(params);
  }
}
