import { useCallback } from 'react';
import type {
  ChatActivePlanContext,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import {
  dispatchWorkspaceComments,
  type WorkspaceCommentDispatchResult,
} from '@/components/chat/submitWorkspaceComments';
import type {
  PlanCommentSubmitHiddenContext,
  PlanCommentSubmitOutcome,
  UsePlanComments,
} from '@/components/plan-explore/usePlanComments';
import { useOpenEdits } from '@/components/shared/openEdits';
import { OWNING_CHAT_UNAVAILABLE_MESSAGE } from '@/lib/chat/owningWorktreeChat';
import { revealWorktreeChatPanel } from '@/lib/panels/plan-panel-open';
import { planViewKey } from '@/stores/planViewStore';
import {
  chatFailurePlace,
  raiseActionFailure,
  raisePlanFailure,
} from '@/stores/actionFailureStore';

export const PLAN_COMMENTS_SEND_REJECTED_MESSAGE =
  "Couldn't send comments to chat. Try again.";

function rejectedSubmitMessage(
  dispatch: WorkspaceCommentDispatchResult | null,
): string {
  return dispatch?.ok === false && dispatch.reason === 'no-chat'
    ? OWNING_CHAT_UNAVAILABLE_MESSAGE
    : PLAN_COMMENTS_SEND_REJECTED_MESSAGE;
}

export function usePlanPanelCommentSubmit(
  plan: Pick<TrackedPlanData, 'projectId' | 'worktreeId' | 'id'>,
  submit: UsePlanComments['submit'],
  viewedRevision: number | null,
  targetChatId?: string,
): () => void {
  const { projectId, worktreeId, id: planId } = plan;

  return useCallback((): void => {
    const scope = { projectId, worktreeId };
    const activePlan: ChatActivePlanContext =
      viewedRevision !== null
        ? { planId, viewedRevisionNumber: viewedRevision }
        : { planId };
    const dispatch: { current: WorkspaceCommentDispatchResult | null } = {
      current: null,
    };
    const send = async (
      message: string,
      hiddenContext: PlanCommentSubmitHiddenContext,
    ): Promise<boolean> => {
      const result = await dispatchWorkspaceComments(
        scope,
        message,
        hiddenContext,
        targetChatId !== undefined
          ? { activePlan, chatId: targetChatId }
          : { activePlan },
      );
      dispatch.current = result;
      return result.ok;
    };
    const showError = (message: string): void => {
      const failure = { source: 'plan-comments-send', message };
      if (targetChatId === undefined) raisePlanFailure(plan, failure);
      else
        raiseActionFailure(
          chatFailurePlace({ projectId, worktreeId, chatId: targetChatId }),
          failure,
        );
    };
    if (useOpenEdits.getState()[planViewKey(projectId, worktreeId, planId)])
      return;
    const settle = (outcome: PlanCommentSubmitOutcome): void => {
      if (outcome === 'sent') {
        if (dispatch.current?.ok) {
          revealWorktreeChatPanel(scope, dispatch.current.chatId);
        }
        return;
      }
      if (
        dispatch.current?.ok === false &&
        dispatch.current.reason === 'owner-changed'
      )
        return;
      if (outcome === 'rejected') {
        showError(rejectedSubmitMessage(dispatch.current));
      }
    };
    void submit(send).then(settle, () => {
      showError(PLAN_COMMENTS_SEND_REJECTED_MESSAGE);
    });
  }, [
    projectId,
    worktreeId,
    planId,
    viewedRevision,
    targetChatId,
    submit,
    plan,
  ]);
}
