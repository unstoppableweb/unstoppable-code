import {
  type AgentForkChatReceipt,
  type AgentForkPort,
} from '@canopy/agent-actions';
import {
  CLOUD_HIDDEN_CONTEXT_MAX_CHARS,
  CLOUD_SPLIT_FOLLOW_UP_CONTEXT_KIND,
  type CloudHiddenContextItem,
} from '@/lib/cloud/cloud-hidden-context';
import { agentActionUuid, type WebAgentActionHost } from './host-context';
import {
  createThenFinish,
  postWriteTurn,
  UNRECORDED_POST_OUTCOMES,
  type KeepReservation,
  type WebAgentBackend,
  type WebPostOutcomes,
} from './web-environment-port';

const FORK_VISIBLE_PROMPT = 'Continue';

export function forkFollowUpTurn(followUpInstruction: string): {
  readonly text: string;
  readonly hiddenContext?: readonly CloudHiddenContextItem[];
} {
  const modelContent = [
    '<system_instruction>',
    'You are now running as an independent forked chat.',
    'Follow-up instruction from the originating tool call:',
    followUpInstruction.replace(
      /<\/system_instruction>/gi,
      '[reserved-delimiter-removed]',
    ),
    '</system_instruction>',
  ].join('\n');
  if (modelContent.length > CLOUD_HIDDEN_CONTEXT_MAX_CHARS) {
    return { text: followUpInstruction };
  }
  return {
    text: FORK_VISIBLE_PROMPT,
    hiddenContext: [
      {
        kind: CLOUD_SPLIT_FOLLOW_UP_CONTEXT_KIND,
        modelContent,
        placement: 'instruction',
      },
    ],
  };
}

export function createWebForkPort(
  backend: WebAgentBackend,
  keepReservation: KeepReservation,
  postOutcomes: WebPostOutcomes = UNRECORDED_POST_OUTCOMES,
): AgentForkPort<WebAgentActionHost> {
  return {
    forkChat: (input, call): Promise<AgentForkChatReceipt> => {
      const userKey = `${String(call.host.user.id)}:${input.idempotencyKey}`;
      return createThenFinish({
        host: call.host,
        idempotencyKey: input.idempotencyKey,
        keepReservation,
        creating: 'forked agent',
        create: (tookEffect) =>
          backend.forkChat(
            call.host,
            {
              forkClaimId: agentActionUuid(`fork:${userKey}`),
              lineage: input.lineage,
            },
            tookEffect,
          ),
        describe: (fork) => `forked agent ${fork.chatId}`,
        finish: async (fork): Promise<AgentForkChatReceipt> => {
          await postWriteTurn(
            backend,
            postOutcomes,
            call.host,
            input.idempotencyKey,
            {
              chatId: fork.chatId,
              ...forkFollowUpTurn(input.followUpInstruction),
            },
          );
          return { chatId: fork.chatId, worktreeId: fork.taskId };
        },
      });
    },
  };
}
