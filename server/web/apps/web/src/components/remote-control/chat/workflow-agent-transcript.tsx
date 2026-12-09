'use client';

import { useEffect, useMemo, useState, type JSX } from 'react';
import {
  delegationRootMessages,
  isVisiblePersistedChatMessage,
  parseAgentTranscriptLines,
  persistedMessageToRemoteControlMessage,
} from '@canopy/agent-transcript';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import { ChatMessageView } from '@canopy/ui-app';
import { LoadingSpinner } from '@canopy/ui-shared/primitives/LoadingSpinner';
import { foldToolResultsIntoToolUses } from '@canopy/ui-shared/lib';
import {
  WorkflowAgentTranscriptFallback,
  type WorkflowAgentTranscriptViewProps,
} from '@canopy/ui-app/workflow-run';

/**
 * A run agent's lines as chat messages, parsed as the desktop card parses
 * them (Claude's transcript, its open turn closed at the end), with each
 * tool's result, which comes in the next message, folded into its call.
 */
function agentMessages(
  lines: readonly string[],
  chatId: string,
): RemoteControlChatMessage[] {
  try {
    const parsed = parseAgentTranscriptLines([...lines], 'claude', {
      closeOpenTurnAtEnd: true,
    });
    return foldToolResultsIntoToolUses(
      delegationRootMessages(parsed.messages)
        .filter(isVisiblePersistedChatMessage)
        .map((message) =>
          persistedMessageToRemoteControlMessage(
            {
              scope: 'worktree',
              chatId,
              message,
              relatedMessages: parsed.messages,
            },
            // Agent lines have no stored row to read full output from.
            { outputLocators: false },
          ),
        ),
    );
  } catch {
    return [];
  }
}

/**
 * A run agent's transcript in a chat's workflow card on web (CAN-9286), read
 * from the computer that ran it by the chat's ids, the run id and the
 * agent's id. Without a transcript, as from a computer that doesn't serve
 * the read or a reply that isn't one, the card keeps the agent's result
 * preview.
 */
export function WebWorkflowAgentTranscript({
  scope,
  runId,
  agentId,
  resultPreview,
}: WorkflowAgentTranscriptViewProps): JSX.Element {
  const agents = useOptionalCanopyClient()?.workflowRuns?.agentTranscripts;
  const { workspaceId, worktreeId, chatId } = scope;
  const supported =
    agents?.supports({ workspaceId, worktreeId, chatId }) === true;
  const key = [workspaceId, worktreeId, chatId, runId, agentId].join('\n');
  // The answer is kept with the read it answers, so another agent's ids
  // show loading until their own read answers.
  const [answer, setAnswer] = useState<{
    readonly key: string;
    readonly lines: readonly string[] | null;
  }>();
  useEffect(() => {
    if (!supported || !agents) return;
    let cancelled = false;
    void agents
      .read({ workspaceId, worktreeId, chatId }, runId, agentId)
      .then(
        (result) => (result.kind === 'transcript' ? result.lines : null),
        () => null,
      )
      .then((lines) => {
        if (!cancelled) setAnswer({ key, lines });
      });
    return (): void => {
      cancelled = true;
    };
  }, [agents, supported, key, workspaceId, worktreeId, chatId, runId, agentId]);
  const lines = !supported
    ? null
    : answer?.key === key
      ? answer.lines
      : undefined;
  const messages = useMemo(
    () => (lines ? agentMessages(lines, chatId) : []),
    [lines, chatId],
  );
  if (lines === undefined)
    return (
      <div className="flex items-center gap-2 py-2 text-xs fg-secondary">
        <LoadingSpinner tone="active" /> Loading transcript…
      </div>
    );
  if (messages.length === 0)
    return <WorkflowAgentTranscriptFallback resultPreview={resultPreview} />;
  return (
    // The desktop card's transcript frame: chat line breaks, a capped height,
    // and the shared message view the chat panels render on both platforms.
    <div
      data-chat-window
      className="max-h-90 overflow-auto"
      data-testid="workflow-agent-transcript"
    >
      <div className="flex flex-col gap-2">
        {messages.map((message) => (
          <ChatMessageView key={message.messageId} message={message} />
        ))}
      </div>
    </div>
  );
}
