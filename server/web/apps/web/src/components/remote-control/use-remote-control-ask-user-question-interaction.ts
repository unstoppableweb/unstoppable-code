import { useEffect, useMemo, useState } from 'react';
import {
  clearAskUserQuestionDraft,
  getAskUserQuestionDraft,
  setAskUserQuestionDraft,
} from '@/lib/remote-control/ask-user-question-drafts';
import type { AskUserQuestionInteraction } from '@canopy/ui-app';
import type { RemoteControlAskUserQuestionAnswer } from '@canopy/protocol/remote-control/shell';
import {
  buildRemoteControlChatAnswerQuestionCommand,
  buildRemoteControlChatDismissQuestionCommand,
  buildRemoteControlChatHistoryRequestCommand,
} from '@/lib/remote-control/state-mutation-service';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

type QuestionMutation = {
  action: 'answer' | 'dismiss';
  commandId?: string;
  reconcileCommandId?: string;
  pendingReconciliation: boolean;
  failed?: boolean;
};

/**
 * Interactive AskUserQuestion (portal → desktop) for one desktop chat,
 * addressed by its workspace, worktree and chat. A Chats or cowork chat is
 * addressed by its project and work entry. Per-request in-flight/error state
 * is keyed by requestId; a projection turning the entry answered/removed, or
 * a failed command, clears/faults the busy state. Mutations are NOT added to
 * the route's waited-command allowlist — each mutation is followed by a
 * serial chat-scoped `portal.state.request` (the authoritative
 * reconciliation), mirroring the composer-setter pattern.
 */
export function useRemoteControlAskUserQuestionInteraction(input: {
  states: RemoteControlChatSummaryEntity['pendingQuestions'];
  workspaceLocalId: string | undefined;
  worktreeLocalId: string | undefined;
  chatId: string | null | undefined;
  disconnected: boolean;
  failedCommandErrors: RemoteControlSessionShellState['failedCommandErrors'];
  onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
}): AskUserQuestionInteraction | null {
  const {
    states,
    workspaceLocalId,
    worktreeLocalId,
    chatId,
    disconnected,
    failedCommandErrors,
    onSendCommand,
  } = input;
  const [questionMutations, setQuestionMutations] = useState<
    Record<string, QuestionMutation>
  >({});

  useEffect(() => {
    const projected = states;
    if (!projected) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setQuestionMutations((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const requestId of Object.keys(prev)) {
          const entry = projected.find(
            (state) => state.requestId === requestId,
          );
          if (!entry || entry.answered) {
            delete next[requestId];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [states]);

  return useMemo<AskUserQuestionInteraction | null>(() => {
    if (!states || states.length === 0) return null;
    if (!workspaceLocalId || !worktreeLocalId || !chatId) return null;
    const runQuestionMutation = (
      requestId: string,
      action: 'answer' | 'dismiss',
      command: {
        type: string;
        target: Record<string, string | undefined>;
        payload: unknown;
      },
    ): void => {
      clearAskUserQuestionDraft(requestId);
      setQuestionMutations((prev) => ({
        ...prev,
        [requestId]: { action, pendingReconciliation: true },
      }));
      void (async (): Promise<void> => {
        try {
          const response = await onSendCommand(command);
          setQuestionMutations((prev) => {
            const current = prev[requestId];
            if (!current || current.action !== action) return prev;
            return {
              ...prev,
              [requestId]: {
                ...current,
                commandId: response.commandId,
                ...(response.error ? { failed: true } : {}),
              },
            };
          });
          // Serial chat-scoped state request = authoritative reconciliation.
          const reconcile = buildRemoteControlChatHistoryRequestCommand({
            workspaceLocalId,
            worktreeLocalId,
            chatLocalId: chatId,
          });
          if (reconcile) {
            const reconcileResponse = await onSendCommand({
              type: reconcile.type,
              ...(reconcile.target ? { target: { ...reconcile.target } } : {}),
              payload: reconcile.payload,
            });
            setQuestionMutations((prev) => {
              const current = prev[requestId];
              if (!current || current.action !== action) return prev;
              return {
                ...prev,
                [requestId]: {
                  ...current,
                  reconcileCommandId: reconcileResponse.commandId,
                  ...(reconcileResponse.error ? { failed: true } : {}),
                },
              };
            });
          }
        } catch {
          // Pre-host rejection: surface the retry error and drop busy so the
          // user can try again. Host-side failures are read from
          // failedCommandErrors.
          setQuestionMutations((prev) => {
            const current = prev[requestId];
            if (!current || current.action !== action) return prev;
            return {
              ...prev,
              [requestId]: {
                ...current,
                pendingReconciliation: false,
                failed: true,
              },
            };
          });
        }
      })();
    };
    return {
      states,
      getDraft: getAskUserQuestionDraft,
      onDraftChange: setAskUserQuestionDraft,
      // Disconnected relay → read-only cached cards with the reconnect helper.
      disconnected,
      getRequestStatus: (requestId) => {
        const mutation = questionMutations[requestId];
        if (!mutation) return undefined;
        const commandFailed =
          mutation.failed === true ||
          (mutation.commandId !== undefined &&
            failedCommandErrors[mutation.commandId] !== undefined) ||
          (mutation.reconcileCommandId !== undefined &&
            failedCommandErrors[mutation.reconcileCommandId] !== undefined);
        if (commandFailed) {
          return {
            errorKind: mutation.action === 'answer' ? 'submit' : 'dismiss',
          };
        }
        return { busy: mutation.action };
      },
      onAnswer: (
        requestId: string,
        answers: RemoteControlAskUserQuestionAnswer[],
      ) =>
        runQuestionMutation(
          requestId,
          'answer',
          buildRemoteControlChatAnswerQuestionCommand({
            workspaceLocalId,
            worktreeLocalId,
            chatId,
            requestId,
            answers,
          }),
        ),
      onDismiss: (requestId: string) =>
        runQuestionMutation(
          requestId,
          'dismiss',
          buildRemoteControlChatDismissQuestionCommand({
            workspaceLocalId,
            worktreeLocalId,
            chatId,
            requestId,
          }),
        ),
    };
  }, [
    states,
    disconnected,
    questionMutations,
    failedCommandErrors,
    chatId,
    workspaceLocalId,
    worktreeLocalId,
    onSendCommand,
  ]);
}
