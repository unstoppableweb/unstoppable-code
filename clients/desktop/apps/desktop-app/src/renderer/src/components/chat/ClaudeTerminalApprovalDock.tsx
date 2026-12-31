import { memo, useCallback, type JSX } from 'react';
import { requestTerminalFocus } from '@/lib/terminal-focus-intent';
import { useChatStore } from '@/stores/chatStore';
import { ToolApprovalDock } from './ToolApprovalDock';

export interface ClaudeTerminalApprovalDockProps {
  projectId: string;
  worktreeId: string;
  chatId: string;
  terminalId: string | undefined;
  ownerDocument: Document | undefined;
}

export const ClaudeTerminalApprovalDock = memo(
  function ClaudeTerminalApprovalDock({
    projectId,
    worktreeId,
    chatId,
    terminalId,
    ownerDocument,
  }: ClaudeTerminalApprovalDockProps): JSX.Element {
    const hasPendingApproval = useChatStore((s) =>
      Object.values(s.pendingApprovals).some(
        (p) =>
          p.projectId === projectId &&
          p.worktreeId === worktreeId &&
          p.chatId === chatId,
      ),
    );
    const focusTerminal = useCallback((): void => {
      if (terminalId) requestTerminalFocus(terminalId, ownerDocument);
    }, [terminalId, ownerDocument]);
    return (
      <div
        className={`mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4${hasPendingApproval ? ' pt-2' : ''}`}
      >
        <ToolApprovalDock
          projectId={projectId}
          worktreeId={worktreeId}
          chatId={chatId}
          focusComposer={focusTerminal}
        />
      </div>
    );
  },
);
