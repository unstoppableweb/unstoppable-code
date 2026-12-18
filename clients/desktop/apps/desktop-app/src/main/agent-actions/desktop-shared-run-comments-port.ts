import {
  AgentPortError,
  type AgentActionCall,
  type AgentSharedRunCommentsPort,
  type SharedRunCommentChat,
  type SharedRunCommentWrite,
} from '@canopy/agent-actions';
import {
  PUBLICATION_GRANTS,
  type PublicationCommentMutationResult,
} from '@canopy/protocol/canopy-core';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import {
  sendPublicationCommentWrite,
  type PublicationCommentWrite,
} from '../lib/daemon-publication-comment-route';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  createCallingTurnStopper,
  type TerminalTurns,
} from './desktop-calling-turn-stop';
import {
  agentActionCaller,
  toAgentPortError,
} from './desktop-environment-port';

type Call = AgentActionCall<CanopyInjectedToolRuntime>;

// The grants the runs:comments channels present (ipc/runs.ts).
const READ_GRANTS = [PUBLICATION_GRANTS.read, 'core.workspace.read'] as const;
const WRITE_GRANTS = [
  PUBLICATION_GRANTS.write,
  'core.workspace.write',
] as const;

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

// shortcut: replay after restart can re-prompt; a receipt peek lands with hosted dedup (CAN-7897)
// Approval runs before the core sees the key, so a replay of a call that
// already posted can still be refused here: the answer must not say nothing
// was ever posted.
const EARLIER_ATTEMPT =
  'But an earlier attempt of this call may already have posted: list the comments before posting again with a new call.';
const NOT_APPROVED = `The shared run comment was not approved, so this call sent nothing. ${EARLIER_ATTEMPT}`;
// A route with no turn signal can't stop a write once it starts.
const NO_TURN_SIGNAL =
  "This chat can't stop a shared run comment once it starts, so it can't post one. This call sent nothing.";

/**
 * One write's approval check, through the calling chat's own approval
 * session (`requestChatApproval`), as every tool's: its mode, its saved and
 * session rules, its prompt dock, and its Stop. Throws unless allowed; on
 * Deny and stop it stops the turn first.
 */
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
  // A Stop while the approval loaded is not yet on the check's signal.
  if (call.signal?.aborted)
    throw new AgentPortError('authorization_conflict', NOT_APPROVED);
  const { type, ...fields } = request;
  // Never rejects: no live chat session, or one that fails, denies.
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
      // The card offers to save a rule for this action, as for any tool.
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

/** The core write an agent action's request names. */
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

/**
 * One write under the tool call's key: through core-daemon while signed in,
 * where a write the daemon declines is a typed, retryable failure, and in
 * process only when no account id is available (CAN-10301).
 */
function send(
  dispatcher: DesktopCanopyDispatcher,
  chat: SharedRunCommentChat,
  request: SharedRunCommentWrite,
  options: Parameters<DesktopCanopyDispatcher['instruction']>[2] & {
    metadata: { idempotencyKey: string };
  },
): Promise<PublicationCommentMutationResult> {
  const write = commentWrite(chat, request);
  return sendPublicationCommentWrite(
    write,
    {
      idempotencyKey: options.metadata.idempotencyKey,
      ...(options.signal ? { signal: options.signal } : {}),
    },
    () => {
      switch (write.name) {
        case 'core.publication.comment.create':
          return dispatcher.instruction(write.name, write.params, options);
        case 'core.publication.comment.reply':
          return dispatcher.instruction(write.name, write.params, options);
        case 'core.publication.comment.update':
          return dispatcher.instruction(write.name, write.params, options);
      }
    },
  );
}

/**
 * `shared_run.comment.*` on desktop: the calling chat's shared run through
 * the dispatcher, as the runs:comments channels reach it. Reads are free;
 * each write passes the chat's approval check, then sends under the tool
 * call's key.
 */
export function createDesktopSharedRunCommentsPort(
  deps: {
    runtime?: () => DesktopCanopyDispatcher;
    terminal?: () => TerminalTurns | Promise<TerminalTurns>;
  } = {},
): AgentSharedRunCommentsPort<CanopyInjectedToolRuntime> {
  const runtime = deps.runtime ?? getDesktopCanopyRuntime;
  // With no known turn the write is refused and nothing stops.
  const stopCallingTurn = createCallingTurnStopper(
    { runtime, ...(deps.terminal ? { terminal: deps.terminal } : {}) },
    'Shared run comment: Deny and stop could not stop the turn.',
  );
  return {
    list: async (chat, call) => {
      try {
        return await runtime().query('core.publication.comment.list', chat, {
          caller: agentActionCaller(call, [...READ_GRANTS]),
          ...(call.signal ? { signal: call.signal } : {}),
        });
      } catch (error) {
        throw toAgentPortError(error);
      }
    },
    write: async (chat, request, idempotencyKey, call) => {
      await approveWrite(request, call, () => stopCallingTurn(call));
      try {
        return await send(runtime(), chat, request, {
          caller: agentActionCaller(call, [...WRITE_GRANTS]),
          metadata: { idempotencyKey },
          // A Stop after approval still cancels before the hosted request.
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
