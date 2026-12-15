import { memo, useCallback, useState, type JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import { useChatStore } from '@/stores/chatStore';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import {
  ToolApprovalDock as SharedToolApprovalDock,
  type ToolApprovalDockDisplayed,
} from '@canopy/ui-shared/components';
import { localProposalChat } from './bot-proposal-rows';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

const EMPTY_PENDING_APPROVALS: ApprovalRequestEvent[] = [];
const PAIRED_COMPUTER_APPROVAL_READ_ONLY_HINT =
  'Answer on the paired computer.';

export interface ToolApprovalDockProps {
  /** Complete active-chat identity used to isolate pending approvals. */
  projectId: string;
  worktreeId: string;
  chatId: string;
  /**
   * Whether a newly displayed card may take focus now. The composer applies
   * `canApprovalTakeFocus` (`approval-focus-policy.ts`) to the live focus and
   * draft. Without it the dock never takes focus on arrival.
   */
  canTakeFocus?: () => boolean;
  /**
   * Returns focus to the composer, keeping its draft, after the last card
   * that owned focus is answered. The host declines when it is hidden.
   */
  focusComposer?: () => void;
}

/**
 * The chat's pending approvals from the store, in the shared approval dock
 * (`@canopy/ui-shared`, see `docs/tool-approvals.md` "The prompt flow"), and
 * the displayed one reported to the App Advisor's UI state.
 */
export const ToolApprovalDock = memo(function ToolApprovalDock({
  projectId,
  worktreeId,
  chatId,
  canTakeFocus,
  focusComposer,
}: ToolApprovalDockProps): JSX.Element {
  const pending = useChatStore(
    useShallow((s): ApprovalRequestEvent[] => {
      const forChat = Object.values(s.pendingApprovals).filter(
        (p) =>
          p.projectId === projectId &&
          p.worktreeId === worktreeId &&
          p.chatId === chatId,
      );
      return forChat.length > 0 ? forChat : EMPTY_PENDING_APPROVALS;
    }),
  );
  const respondToApproval = useChatStore((s) => s.respondToApproval);
  // A paired computer's answer carries the fence of this press (CAN-8566).
  const onRespond = useCallback(
    (requestId: string, decision: ApprovalPromptDecision): Promise<void> =>
      respondToApproval(requestId, decision, mintFenceTokenFor(projectId)),
    [projectId, respondToApproval],
  );
  const { chatApprovalMode, chatApprovalRespond, chatSecretAnswers } =
    useScopeCapabilities({ projectId });
  // Approval rules live where approval modes do: a cloud chat keeps neither,
  // so its card offers Allow once and Deny only, as the web's does.
  const ruleScopes = chatApprovalMode === true;
  const respondToSecretApproval = useChatStore(
    (s) => s.respondToSecretApproval,
  );
  const [displayed, setDisplayed] = useState<ToolApprovalDockDisplayed | null>(
    null,
  );
  const current = displayed
    ? pending.find((p) => p.requestId === displayed.request.requestId)
    : undefined;
  // A paired computer's secret entry and file picker open only there
  // (CAN-8566), so those cards stay read-only here.
  const shown = current ?? pending[0];
  const answersOnlyThere =
    isPairedComputerId(projectId) &&
    shown !== undefined &&
    ((shown.secretInput !== undefined && chatSecretAnswers !== true) ||
      shown.details.kind === 'browser-file-request');
  const readOnlyHint =
    chatApprovalRespond === false || answersOnlyThere
      ? PAIRED_COMPUTER_APPROVAL_READ_ONLY_HINT
      : undefined;

  useCurrentUiStateReporter(
    'chat.toolApprovalDock',
    displayed && current
      ? {
          visible: true,
          pendingCount: displayed.count,
          selectedIndex: displayed.index,
          provider: current.provider,
          requestKind: current.details.kind,
          subagent: Boolean(current.subagentId),
        }
      : null,
  );
  return (
    <SharedToolApprovalDock
      chatKey={`${projectId}\u0000${worktreeId}\u0000${chatId}`}
      pending={pending}
      onRespond={onRespond}
      // Without it a secret approval can only be denied.
      {...(chatSecretAnswers === true
        ? { onRespondSecretInput: respondToSecretApproval }
        : {})}
      canTakeFocus={canTakeFocus}
      focusComposer={focusComposer}
      onDisplayedChange={setDisplayed}
      ruleScopes={ruleScopes}
      // CAN-9953: turned on only at the computer whose Bots it covers.
      botAlwaysAllow={localProposalChat(chatId) !== undefined}
      {...(readOnlyHint !== undefined ? { readOnlyHint } : {})}
    />
  );
});
