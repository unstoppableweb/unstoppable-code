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

/** The visible prompt of a fork whose instruction rides hidden, as on desktop. */
const FORK_VISIBLE_PROMPT = 'Continue';

/**
 * The follow-up turn of a fork: `Continue`, with the instruction in a hidden
 * system instruction identifying the fork, worded as desktop's handoff. An
 * instruction too long for one hidden item is posted as the visible prompt
 * instead.
 */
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

/**
 * StartForkedAgent on cloud: the branch fork of the calling chat, which
 * Canopy opens as a new task, then the follow-up turn posted to it
 * ({@link forkFollowUpTurn}). Both steps are keyed by the call's idempotency
 * key, so a retried call converges on one fork and one turn. Branched agents
 * need a local worktree and are not offered.
 *
 * Once the fork exists its reservation is committed, so it stays counted
 * against the limits whatever happens to the follow-up. If the fork fails
 * after it exists, or the commit or the post then fails, the call answers
 * an unknown outcome, so the key
 * stays uncertain; the reservation and the fork, found again by its claim
 * id, are the partial state a retry with the same key resumes from,
 * posting the follow-up under the same request id and asking to recover
 * the turn. Only a failed fork releases the reservation.
 */
export function createWebForkPort(
  backend: WebAgentBackend,
  /** Commits the reservation the call's idempotency key holds. */
  keepReservation: KeepReservation,
  /** Posts whose outcome was unknown, so a retry recovers the turn. */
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
