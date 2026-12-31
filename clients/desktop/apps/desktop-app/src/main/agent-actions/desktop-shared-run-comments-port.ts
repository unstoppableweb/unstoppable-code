import {
  AgentPortError,
  type AgentActionCall,
  type AgentSharedRunCommentsPort,
  type SharedRunCommentChat,
  type SharedRunCommentWrite,
} from '@canopy/agent-actions';
import { PUBLICATION_GRANTS } from '@canopy/protocol/canopy-core';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import {
  sendPublicationCommentWrite,
  type PublicationCommentWrite,
} from '../lib/daemon-publication-comment-route';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { createCallingTurnStopper } from './desktop-calling-turn-stop';
import {
  agentActionCaller,
  toAgentPortError,
} from './desktop-environment-port';

type Call = AgentActionCall<CanopyInjectedToolRuntime>;

const READ_GRANTS = [PUBLICATION_GRANTS.read, 'core.workspace.read'] as const;

const PROMPTS: Record<
  SharedRunCommentWrite['type'],
  { title: string; description: string }
> = {
  'shared_run.comment.create': {
    title: 'Comment on shared run',
    description:
      "Post a comment as you on this chat's shared run. Anyone the run is shared with can read it.",
  },
  'shared_run.comment.reply': {
    title: 'Reply on shared run',
    description:
      "Post a reply as you on this chat's shared run. Anyone the run is shared with can read it.",
  },
  'shared_run.comment.update': {
    title: 'Change shared run thread',
    description:
      "Resolve or reopen a comment thread on this chat's shared run.",
  },
};

const EARLIER_ATTEMPT =
  'But an earlier attempt of this call may already have posted: list the comments before posting again with a new call.';
const NOT_APPROVED = `The shared run comment was not approved, so this call sent nothing. ${EARLIER_ATTEMPT}`;
const NO_TURN_SIGNAL =
  "This chat can't stop a shared run comment once it starts, so it can't post one. This call sent nothing.";

async function approveWrite(
  request: SharedRunCommentWrite,
  call: Call,
  stopTurn: () => Promise<void>,
): Promise<void> {
  if (!call.signal)
    throw new AgentPortError('surface_unavailable', NO_TURN_SIGNAL);
  if (!call.scope || call.signal.aborted)
    throw new AgentPortError(
      'surface_unavailable',
      'Shared run comments need a live calling chat to ask in.',
    );
  const { requestChatApproval } =
    await import('../approvals/approval-session-registry');
  if (call.signal?.aborted)
    throw new AgentPortError('authorization_conflict', NOT_APPROVED);
  const { type, ...fields } = request;
  const outcome = await requestChatApproval(
    call.scope.workspaceId,
    call.scope.worktreeId,
    call.scope.chatId,
    { kind: 'tool', toolName: type },
    {
      ...PROMPTS[type],
      details: {
        kind: 'tool',
        toolName: type,
        inputSummary: JSON.stringify(fields),
      },
      suggestedTarget: { kind: 'tool', toolName: type },
      toolUseId: call.toolUseId,
      ...(call.signal ? { signal: call.signal } : {}),
    },
  );
  if (outcome.decision !== 'allow' || call.signal?.aborted) {
    if (outcome.stopTurn) await stopTurn();
    throw new AgentPortError('authorization_conflict', NOT_APPROVED);
  }
}

function commentWrite(
  chat: SharedRunCommentChat,
  request: SharedRunCommentWrite,
): PublicationCommentWrite {
  switch (request.type) {
    case 'shared_run.comment.create':
      return {
        name: 'core.publication.comment.create',
        params: { ...chat, body: request.body, anchor: request.anchor },
      };
    case 'shared_run.comment.reply':
      return {
        name: 'core.publication.comment.reply',
        params: { ...chat, threadId: request.threadId, body: request.body },
      };
    case 'shared_run.comment.update':
      return {
        name: 'core.publication.comment.update',
        params: { ...chat, threadId: request.threadId, status: request.status },
      };
  }
}

export function createDesktopSharedRunCommentsPort(): AgentSharedRunCommentsPort<CanopyInjectedToolRuntime> {
  const stopCallingTurn = createCallingTurnStopper(
    'Shared run comment: Deny and stop could not stop the turn.',
  );
  return {
    list: async (chat, call) => {
      try {
        return await getDesktopCanopyRuntime().query(
          'core.publication.comment.list',
          chat,
          {
            caller: agentActionCaller(call, [...READ_GRANTS]),
            ...(call.signal ? { signal: call.signal } : {}),
          },
        );
      } catch (error) {
        throw toAgentPortError(error);
      }
    },
    write: async (chat, request, idempotencyKey, call) => {
      await approveWrite(request, call, () => stopCallingTurn(call));
      try {
        return await sendPublicationCommentWrite(commentWrite(chat, request), {
          idempotencyKey,
          ...(call.signal ? { signal: call.signal } : {}),
        });
      } catch (error) {
        throw toAgentPortError(error);
      }
    },
  };
}

export const desktopSharedRunCommentsPort =
  createDesktopSharedRunCommentsPort();
