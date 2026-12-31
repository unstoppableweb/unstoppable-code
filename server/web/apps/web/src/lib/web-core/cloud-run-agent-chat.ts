import { z } from 'zod';
import type { WorkerPipelineExecutionDetail } from '@canopy/protocol/canopy-core';

const id = z.string().min(1).max(512);

export const CloudRunAgentChatSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
});
export type CloudRunAgentChat = z.output<typeof CloudRunAgentChatSchema>;

export type CloudRunInitiator = NonNullable<
  WorkerPipelineExecutionDetail['initiation']['initiator']
>;

export interface CloudRunInitiationStart {
  readonly scheduleId?: string | undefined;
  readonly agentOrigin?: CloudRunAgentChat | undefined;
  readonly callerChat?: CloudRunAgentChat | undefined;
}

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
