// ---------------------------------------------------------------------------
// The agent chat that started a cloud run (CAN-6339, plan CP-41): desktop's
// `PipelineAgentChatAddress` for a cloud chat, whose project is its cloud
// project, whose task is its task (`taskChatExternalId ?? chatId`, as
// `worktree.list` names it) and whose chat is itself.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import type { WorkerPipelineExecutionDetail } from '@canopy/protocol/canopy-core';

const id = z.string().min(1).max(512);

export const CloudRunAgentChatSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
});
export type CloudRunAgentChat = z.output<typeof CloudRunAgentChatSchema>;

/** Who started a run, as desktop's `PipelineExecutionInitiator`. */
export type CloudRunInitiator = NonNullable<
  WorkerPipelineExecutionDetail['initiation']['initiator']
>;

/** What `cloudRunInitiation` reads of a run's recorded start. */
export interface CloudRunInitiationStart {
  readonly scheduleId?: string | undefined;
  readonly agentOrigin?: CloudRunAgentChat | undefined;
  readonly callerChat?: CloudRunAgentChat | undefined;
}

/**
 * Who started a run, as desktop records it (CAN-6764): a schedule's
 * automation (the schedule is the automation); else the agent chat that
 * started it, a cloud chat (`agentOrigin`) or the chat a wire caller named on
 * its own host (`callerChat`, CAN-6391), attributed to `app_advisor` as
 * desktop attributes its agents' runs; else the person. The run's projection
 * reports it, and its portable start sends it to the host.
 */
export function cloudRunInitiation(start: CloudRunInitiationStart | null): {
  readonly source: 'user' | 'automation' | 'app_advisor';
  readonly initiator: CloudRunInitiator;
} {
  if (start?.scheduleId !== undefined)
    return {
      source: 'automation',
      initiator: { kind: 'automation', automationId: start.scheduleId },
    };
  const chat = start?.agentOrigin ?? start?.callerChat;
  if (chat !== undefined)
    return { source: 'app_advisor', initiator: { kind: 'agent', chat } };
  return { source: 'user', initiator: { kind: 'user' } };
}
