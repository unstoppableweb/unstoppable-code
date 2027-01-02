import { randomUUID } from 'node:crypto';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  CoreChatMessageSendAgentSendSchema,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
} from '@canopy/protocol/canopy-core';

const ACTION = 'owner.chat.agentSend.check';
const AGENT_SEND_OWNER_SCOPE = 'core:chat-agent-send';
const CHECK_LIMIT_MS = 5_000;

const SenderSchema = CoreChatMessageSendAgentSendSchema.pick({
  agentSent: true,
  provenance: true,
  hiddenContext: true,
  setup: true,
});

export type DaemonAgentSendAnswer =
  | { readonly status: 'allowed' }
  | { readonly status: 'refused'; readonly message: string }
  | { readonly status: 'unknown'; readonly unanswered?: true };

export type CheckDaemonAgentSend = (message: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly sender: {
    readonly agentSent: unknown;
    readonly provenance: unknown;
    readonly hiddenContext: unknown;
    readonly setup?: unknown;
  };
}) => Promise<DaemonAgentSendAnswer>;

const UNKNOWN: DaemonAgentSendAnswer = { status: 'unknown' };

export function createDaemonAgentSendCheck({
  owner,
  onError,
  limitMs = CHECK_LIMIT_MS,
}: {
  readonly owner:
    | Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>
    | undefined;
  readonly onError?: (error: unknown) => void;
  readonly limitMs?: number;
}): CheckDaemonAgentSend {
  return async ({ sender, projectId, worktreeId, chatId, messageId }) => {
    if (
      !owner?.ownerSubscribed() ||
      !owner.broker.servesOwner(
        ACTION,
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS[ACTION],
      )
    )
      return UNKNOWN;
    try {
      const { result } = await owner.broker.raiseOwner(
        {
          requestId: randomUUID(),
          executionId: AGENT_SEND_OWNER_SCOPE,
          jobId: '_run',
          stepId: '_run',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + limitMs).toISOString(),
          request: {
            action: ACTION,
            projectId,
            worktreeId,
            chatId,
            messageId,
            agentSend: SenderSchema.parse(sender),
          },
        },
        AbortSignal.timeout(limitMs),
      );
      if (
        result.status !== 'owner' ||
        result.value.kind !== 'chat.agentSend.check'
      )
        return UNKNOWN;
      const { answer } = result.value;
      if (answer.status === 'allowed') return { status: 'allowed' };
      return answer.status === 'refused'
        ? { status: 'refused', message: answer.message }
        : UNKNOWN;
    } catch (error) {
      onError?.(error);
      return { status: 'unknown', unanswered: true };
    }
  };
}
