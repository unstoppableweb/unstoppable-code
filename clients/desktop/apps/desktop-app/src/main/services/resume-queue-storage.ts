import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_RESUME_QUEUE_MAX_ERROR,
  CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
} from '@canopy/protocol/canopy-core';
import type { ResumeQueueSnapshot } from '@canopy/desktop-shared/types';
import { sendResumeQueueCall } from '../canopy-runtime/daemon-resume-queue-route';

/*
 * The resume queue storage client (CAN-9909, CAN-4708). Core-daemon is the
 * single writer of `<data>/resume-queue.json` on macOS, Linux and Windows;
 * Electron main sends every load and save through
 * `core.agent.usageLimit.resumeQueue.{load,save}` and never touches the file.
 * Corrupt or unsupported state rejects with the same message so the queue
 * pauses without discarding saved intent. A daemon outage fails closed, typed,
 * with no local file fallback.
 */

function isUnreadableError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.agent.usageLimit.unreadable'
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

/** Daemon-backed queue persistence. Never reads or writes files in Electron main. */
export class ResumeQueueStorage {
  async load(): Promise<ResumeQueueSnapshot | null> {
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
      if (isUnreadableError(error)) {
        const failure = new Error(
          'Resume queue state is unsupported or corrupt.',
        );
        Object.assign(failure, { cause: error });
        throw failure;
      }
      throw error;
    }
  }

  async save(snapshot: ResumeQueueSnapshot): Promise<void> {
    const raw = await sendResumeQueueCall({
      operation: 'core.agent.usageLimit.resumeQueue.save',
      params: { snapshot: wireSnapshot(snapshot) },
    });
    CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
      'core.agent.usageLimit.resumeQueue.save'
    ].result.parse(raw);
  }
}
