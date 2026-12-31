import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import { TerminalPane } from '@/components/terminal/TerminalPane';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { requestTerminalFocus } from '@/lib/terminal-focus-intent';
import { useChatStore, useChatTabRenderState } from '@/stores/chatStore';
import {
  useClaudeTerminalStore,
  type ClaudeTerminalClientState,
} from '@/stores/claudeTerminalStore';
import { claudeTerminalInterrupt } from '@/stores/chat/claudeTerminalPrompt';
import {
  queuedRowForceAction,
  type QueuedRowForceAction,
} from '@/stores/chat/queue-mirror';
import { localTurnActivity } from '@/stores/chat/turn-activity';
import type { ChatTab, QueuedChatMessage } from '@/stores/chat/types';
import { useCancelRunningChatShortcut } from './useCancelRunningChatShortcut';
import type { ClaudeTerminalLaunchRequest } from '@canopy/desktop-shared/types';
import {
  Surface,
  Button,
  Inline,
  LoadingSpinner,
} from '@canopy/ui-shared/components';

const COPY_STARTING = 'Starting Claude Code…';
const COPY_LAUNCH_FAILED =
  'Unable to start Claude Code. Check the bundled Claude binary and try again.';
const COPY_UNAVAILABLE =
  'Claude Code terminal mode is unavailable on this platform.';

export interface ClaudeCodeTerminalExperienceProps {
  projectId: string;
  worktreeId: string;
  chatId: string;
  assistantMode?: ClaudeTerminalLaunchRequest['assistantMode'];
  unsupported?: boolean;
  isActivePanel?: boolean;
  cancelShortcutOwnerDocument?: Document;
  cancelShortcutTargetRootRef?: RefObject<HTMLElement | null>;
}

export function ClaudeCodeTerminalExperience({
  projectId,
  worktreeId,
  chatId,
  assistantMode,
  unsupported,
  isActivePanel = true,
  cancelShortcutOwnerDocument,
  cancelShortcutTargetRootRef,
}: ClaudeCodeTerminalExperienceProps): JSX.Element {
  const ensureClaudeTerminal = useChatStore((s) => s.ensureClaudeTerminal);
  const runtime: ClaudeTerminalClientState | undefined = useClaudeTerminalStore(
    (state) => state.byChat[`${projectId}/${worktreeId}/${chatId}`],
  );
  const [launchAttempt, setLaunchAttempt] = useState(0);
  const experienceRootRef = useRef<HTMLDivElement | null>(null);
  const handleCancelRunningTurn = useCallback((): void => {
    if (runtime?.turnState !== 'running' || !runtime.terminalId) {
      return;
    }
    const terminalId = runtime.terminalId;

    void (async (): Promise<void> => {
      try {
        await window.api.claudeTerminal.interrupt({
          projectId,
          worktreeId,
          chatId,
        });
      } catch (error) {
        reportRendererConsoleError('Claude terminal interrupt failed', {
          error,
        });
      }
    })();
    void (async (): Promise<void> => {
      try {
        await window.api.terminal.write(claudeTerminalInterrupt(terminalId));
      } catch (error) {
        reportRendererConsoleError('Claude terminal Ctrl-C write failed', {
          error,
        });
      }
    })();
    useClaudeTerminalStore
      .getState()
      .markUserInterrupted(projectId, worktreeId, chatId);
  }, [chatId, projectId, runtime?.terminalId, runtime?.turnState, worktreeId]);

  useCancelRunningChatShortcut({
    enabled:
      isActivePanel &&
      runtime?.turnState === 'running' &&
      Boolean(runtime.terminalId),
    onCancel: handleCancelRunningTurn,
    chatKey: `${projectId}/${worktreeId}/${chatId}`,
    ownerDocument: cancelShortcutOwnerDocument,
    targetRootRef: cancelShortcutTargetRootRef ?? experienceRootRef,
  });

  const restartPendingRef = useRef(false);
  const restartRelaunchSeenRef = useRef(false);
  const observedFirstRuntimeRef = useRef(false);
  const launchedDuringThisMountRef = useRef(false);
  const launchAlreadyInProgressOnMountRef = useRef(
    runtime?.launchStatus === 'starting' && !runtime.terminalId,
  );
  useEffect(() => {
    if (runtime === undefined) return;
    if (!observedFirstRuntimeRef.current) {
      observedFirstRuntimeRef.current = true;
      launchedDuringThisMountRef.current =
        !runtime.terminalId && !launchAlreadyInProgressOnMountRef.current;
      return;
    }
    if (!launchedDuringThisMountRef.current) return;
    if (!runtime.terminalId) return;
    if (!isActivePanel) return;
    launchedDuringThisMountRef.current = false;
    requestTerminalFocus(
      runtime.terminalId,
      experienceRootRef.current?.ownerDocument ?? document,
    );
  }, [isActivePanel, runtime]);

  const handleRestart = useCallback((): void => {
    restartPendingRef.current = true;
    restartRelaunchSeenRef.current = false;
    setLaunchAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!restartPendingRef.current) return;
    if (runtime === undefined) return;
    if (!restartRelaunchSeenRef.current) {
      if (runtime.launchStatus !== 'ready' || !runtime.terminalId) {
        restartRelaunchSeenRef.current = true;
      }
      return;
    }
    if (runtime.launchStatus !== 'ready' || !runtime.terminalId) return;
    if (!isActivePanel) return;
    restartPendingRef.current = false;
    restartRelaunchSeenRef.current = false;
    requestTerminalFocus(
      runtime.terminalId,
      experienceRootRef.current?.ownerDocument ?? document,
    );
  }, [isActivePanel, runtime]);

  const hasQueuedMessages = useChatTabRenderState(
    { projectId, worktreeId, chatId },
    ({ tab }) => (tab?.queuedMessages.length ?? 0) > 0,
  );
  const autoSendOwnsLaunch =
    runtime?.autoSendPending === true &&
    !runtime.terminalId &&
    hasQueuedMessages;
  useEffect(() => {
    if (unsupported) return;
    if (autoSendOwnsLaunch) return;
    void ensureClaudeTerminal(
      chatId,
      { projectId, worktreeId },
      undefined,
      undefined,
      assistantMode ? { assistantMode } : undefined,
    ).catch(() => undefined);
  }, [
    ensureClaudeTerminal,
    chatId,
    projectId,
    worktreeId,
    assistantMode,
    unsupported,
    autoSendOwnsLaunch,
    launchAttempt,
  ]);

  if (unsupported) {
    return (
      <StatusMessage
        testId="claude-code-experience-unsupported"
        message={COPY_UNAVAILABLE}
      />
    );
  }

  const launchStatus = runtime?.launchStatus ?? 'idle';
  const turnState = runtime?.turnState ?? 'uninitialized';

  if (launchStatus === 'error') {
    return (
      <StatusMessage
        testId="claude-code-experience-launch-error"
        message={runtime?.errorMessage ?? COPY_LAUNCH_FAILED}
        actionLabel="Restart Claude Code"
        onAction={handleRestart}
      />
    );
  }

  if (turnState === 'exited') {
    return (
      <StatusMessage
        testId="claude-code-experience-exited"
        message="Claude Code exited."
        actionLabel="Restart Claude Code"
        onAction={handleRestart}
      />
    );
  }

  if (
    launchStatus !== 'ready' ||
    !runtime?.terminalId ||
    turnState === 'starting' ||
    turnState === 'uninitialized'
  ) {
    return (
      <StatusMessage
        testId="claude-code-experience-starting"
        message={COPY_STARTING}
        spinner
      />
    );
  }

  return (
    <div
      ref={experienceRootRef}
      data-testid="claude-code-experience-ready"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <TerminalPane
        terminalId={runtime.terminalId}
        live
        restoreOnMount={false}
        readOnlyMessage={null}
        addToChatSelectionHelper={false}
        pasteDroppedFiles
        focused={isActivePanel}
        onFocus={(): void => {}}
      />
      <KeptPromptLine
        projectId={projectId}
        worktreeId={worktreeId}
        chatId={chatId}
      />
      {runtime.firstOutputAt === undefined ? (
        <Surface
          data-testid="claude-code-experience-booting"
          variant="pane"
          className="absolute inset-0 z-10 flex items-center justify-center"
        >
          <div className="flex items-center gap-2 text-s fg-secondary">
            <LoadingSpinner tone="secondary" sizePx={12} decorative />
            <span>{COPY_STARTING}</span>
          </div>
        </Surface>
      ) : null}
    </div>
  );
}

const KEPT_PROMPT_ACTIONS: Record<QueuedRowForceAction, string> = {
  'run-now': 'Run now',
  'start-now': 'Start now',
  interrupt: 'Interrupt',
  retry: 'Try again',
};
const KEPT_PROMPT_HIDE_MS = 1_500;

function keptPromptOf(tab: ChatTab | undefined): QueuedChatMessage | undefined {
  const head = tab?.queuedMessages[0];
  return head?.dispatchOptions?.acceptedInputId !== undefined &&
    head.reason !== undefined
    ? head
    : undefined;
}

function KeptPromptLine(
  target: Pick<
    ClaudeCodeTerminalExperienceProps,
    'projectId' | 'worktreeId' | 'chatId'
  >,
): JSX.Element | null {
  const reason = useChatTabRenderState(
    target,
    ({ tab }) => keptPromptOf(tab)?.reason,
  );
  const action = useChatTabRenderState(target, ({ tab, runtime }) => {
    const kept = keptPromptOf(tab);
    return tab && kept
      ? queuedRowForceAction(kept, localTurnActivity(tab, Date.now(), runtime))
      : undefined;
  });
  const [lastReason, setLastReason] = useState(reason);
  const [lastAction, setLastAction] = useState(action);
  useEffect(() => {
    if (reason !== undefined) {
      setLastReason(reason);
      setLastAction(action);
      return undefined;
    }
    const timer = setTimeout(
      () => setLastReason(undefined),
      KEPT_PROMPT_HIDE_MS,
    );
    return (): void => clearTimeout(timer);
  }, [reason, action]);
  const shownReason = reason ?? lastReason;
  const shownAction = reason === undefined ? lastAction : action;
  if (shownReason === undefined) return null;
  return (
    <Surface
      data-testid="claude-code-kept-prompt"
      variant="pane"
      role="status"
      padding="compact-toolbar"
      className="absolute inset-x-0 top-0 z-10"
    >
      <Inline gap="item">
        <span className="min-w-0 flex-1 text-s fg-secondary">
          {shownReason}
        </span>
        {shownAction ? (
          <Button
            variant="secondary"
            size="compact"
            data-testid="claude-code-kept-prompt-action"
            disabled={reason === undefined}
            onClick={(): void => {
              const { worktreeChats, forceQueuedMessage } =
                useChatStore.getState();
              const tab = worktreeChats[
                `${target.projectId}/${target.worktreeId}`
              ]?.tabs.find(({ id }) => id === target.chatId);
              if (keptPromptOf(tab))
                forceQueuedMessage(0, target, { releaseHold: true });
            }}
          >
            {KEPT_PROMPT_ACTIONS[shownAction]}
          </Button>
        ) : null}
      </Inline>
    </Surface>
  );
}

interface StatusMessageProps {
  testId: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  spinner?: boolean;
}

function StatusMessage({
  testId,
  message,
  actionLabel,
  onAction,
  spinner,
}: StatusMessageProps): JSX.Element {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6"
      data-testid={testId}
    >
      <div className="flex items-center gap-2 text-s fg-secondary">
        {spinner ? (
          <LoadingSpinner tone="secondary" sizePx={12} decorative />
        ) : null}
        <span>{message}</span>
      </div>
      {actionLabel && onAction ? (
        <Button
          size="compact"
          onClick={onAction}
          data-testid={`${testId}-action`}
        >
          {actionLabel}
        </Button>
      ) : null}
    </div>
  );
}
