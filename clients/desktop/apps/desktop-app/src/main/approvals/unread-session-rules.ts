import type { ApprovalCheck } from '@canopy/desktop-shared/types';
import { FAIL_CLOSED_MESSAGE } from '@canopy/protocol/approvals';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import type {
  ApprovalCheckDisplay,
  ApprovalOutcome,
  ApprovalSessionContext,
  ApprovalSessionHandle,
} from './approval-service';
import { registerApprovalSession } from './approval-session-registry';

type Chat = Pick<ApprovalSessionContext, 'projectId' | 'worktreeId' | 'chatId'>;

const chatKey = ({ projectId, worktreeId, chatId }: Chat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

const readChats = new Set<string>();

export function noteSessionRulesRead(chat: Chat, read: boolean): void {
  if (read) readChats.add(chatKey(chat));
  else readChats.delete(chatKey(chat));
}

const ALWAYS_ASK: ApprovalCheck = {
  kind: 'browser-file-request',
  origin: '',
  topOrigin: '',
  multiple: false,
};

export function guardUnreadSessionRules(
  chat: Chat & Pick<ApprovalSessionContext, 'trackChatTurn'>,
  handle: ApprovalSessionHandle,
): ApprovalSessionHandle {
  if (isChatStateConstructionAdmitted() || chat.trackChatTurn === false)
    return handle;
  const rulesRead = (): boolean => readChats.has(chatKey(chat));
  const denied = async (check: ApprovalCheck): Promise<boolean> =>
    !handle.evaluate || (await handle.evaluate(check)) === 'deny';
  const failClosed: ApprovalOutcome = {
    decision: 'deny',
    message: FAIL_CLOSED_MESSAGE,
  };

  let stops = 0;

  const check = async (
    requested: ApprovalCheck,
    display: ApprovalCheckDisplay,
  ): Promise<ApprovalOutcome> => {
    if (rulesRead()) return handle.check(requested, display);
    const stopsBefore = stops;
    const refused = await denied(requested);
    if (stops !== stopsBefore) return failClosed;
    if (refused) {
      const outcome = await handle.check(requested, display);
      return outcome.decision === 'deny' ? outcome : failClosed;
    }
    const { suggestedTarget: _unanswerable, ...once } = display;
    void _unanswerable;
    const outcome = await handle.check(ALWAYS_ASK, once);
    return outcome.decision === 'allow' &&
      ((await denied(requested)) || stops !== stopsBefore)
      ? failClosed
      : outcome;
  };

  const evaluate = async (
    requested: ApprovalCheck,
  ): Promise<'allow' | 'deny' | 'prompt'> => {
    if (rulesRead()) return (await handle.evaluate?.(requested)) ?? 'deny';
    return (await denied(requested)) ? 'deny' : 'prompt';
  };

  const unregister = registerApprovalSession(
    chat.projectId,
    chat.worktreeId,
    chat.chatId,
    { check, evaluate, reevaluatePendingApprovals: () => Promise.resolve() },
  );
  return {
    ...handle,
    check,
    evaluate,
    ...(handle.policyContextKey && {
      policyContextKey: () =>
        JSON.stringify([rulesRead(), handle.policyContextKey?.()]),
    }),
    ...(handle.invalidatePending && {
      invalidatePending: () => {
        stops += 1;
        handle.invalidatePending?.();
      },
    }),
    dispose: () => {
      unregister();
      handle.dispose();
    },
  };
}
