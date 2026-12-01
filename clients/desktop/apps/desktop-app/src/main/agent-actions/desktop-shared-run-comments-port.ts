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
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { ClaudeTerminalSessionService } from '../integration/claude-terminal-session-service';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  agentActionCaller,
  toAgentPortError,
} from './desktop-environment-port';

type Call = AgentActionCall<CanopyInjectedToolRuntime>;
type TerminalTurns = Pick<
  ClaudeTerminalSessionService,
  'runningTurnUserMessageId' | 'interruptTurn'
>;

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

function send(
  dispatcher: DesktopCanopyDispatcher,
  chat: SharedRunCommentChat,
  request: SharedRunCommentWrite,
  options: Parameters<DesktopCanopyDispatcher['instruction']>[2],
): Promise<PublicationCommentMutationResult> {
  switch (request.type) {
    case 'shared_run.comment.create':
      return dispatcher.instruction(
        'core.publication.comment.create',
        { ...chat, body: request.body, anchor: request.anchor },
        options,
      );
    case 'shared_run.comment.reply':
      return dispatcher.instruction(
        'core.publication.comment.reply',
        { ...chat, threadId: request.threadId, body: request.body },
        options,
      );
    case 'shared_run.comment.update':
      return dispatcher.instruction(
        'core.publication.comment.update',
        { ...chat, threadId: request.threadId, status: request.status },
        options,
      );
  }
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
  const terminal =
    deps.terminal ??
    (async (): Promise<TerminalTurns> =>
      (
        await import('../integration/claude-terminal-session-service')
      ).getClaudeTerminalSessionService());
  // Deny and stop ends the calling turn, and only it: the exact-turn Stop
  // (CAN-5485) never ends a newer one. The surface names a keyed write's
  // turn as `<chatId>:<userMessageId>`; with no known turn the write is
  // refused and nothing stops.
  const stopCallingTurn = async (call: Call): Promise<void> => {
    const chatId = call.scope?.chatId;
    if (chatId === undefined || !call.turnKey?.startsWith(`${chatId}:`)) return;
    const turnId = call.turnKey.slice(chatId.length + 1);
    // A managed Claude terminal turn has no agent session for the native
    // Stop to reach, so its own terminal stops it.
    const scope = call.scope;
    const terminalTurns = await terminal();
    const stop =
      scope &&
      terminalTurns.runningTurnUserMessageId(
        scope.workspaceId,
        scope.worktreeId,
        chatId,
      ) === turnId
        ? terminalTurns.interruptTurn({
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            chatId,
            userMessageId: turnId,
          })
        : runtime().instruction(
            'core.chat.turn.cancel',
            { chatId, turnId, reason: 'user' },
            { caller: agentActionCaller(call, ['core.chat.write']) },
          );
    await stop
      // The refusal stands either way; a failed Stop is only logged.
      .catch((error: unknown) =>
        logMainProcessWarn(
          'Shared run comment: Deny and stop could not stop the turn.',
          error,
        ),
      );
  };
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
