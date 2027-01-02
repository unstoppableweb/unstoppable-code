import { EmptyState, Surface } from '@canopy/ui-shared/components';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { PIPELINE_EDITOR_REQUIRED_SKILL_REF } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import type { WorkflowChatLocator } from '@canopy/desktop-shared/types';
import { useChatStore, useWorktreeChatRenderState } from '@/stores/chatStore';
import { ChatContent } from '@/components/chat/ChatContent';
import { ChatTabBar } from '@/components/chat/ChatTabBar';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import {
  toActiveComposerView,
  toActiveTranscriptView,
} from '@/components/chat/types';
import {
  PipelineAssistantStarters,
  type PipelineAssistantContext,
} from '@canopy/ui-app/workflows';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import {
  pipelineAssistantChatKey,
  pipelineAssistantTarget,
  shownWorkflowScopeIdForItem,
  workflowEditAssistantItemKey,
} from './pipelineAssistantScope';
import { useWorkflowChatScope } from './useWorkflowChatScope';
import { resolveWorkflowChatLocatorForEditTarget } from './workflowChatLocator';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { workflowEditKey } from '@/lib/workflows/edit-target';
import { openPipelineAssistantChat } from './pipelineAssistantConversation';
import {
  PIPELINE_ASSISTANT_NEW_CHAT_EVENT,
  consumePipelineAssistantNewChatRequest,
} from '@/lib/pipelineAssistantEvents';

const REQUIRED_PIPELINE_SKILL_REFS = [PIPELINE_EDITOR_REQUIRED_SKILL_REF];

interface PipelineChatPanelProps {
  creating?: boolean;
  assistantContext?: PipelineAssistantContext;
}

export function PipelineChatPanel({
  creating = false,
  assistantContext,
}: PipelineChatPanelProps): JSX.Element {
  const clearQueuedMessage = useChatStore((s) => s.clearQueuedMessage);
  const forceQueuedMessage = useChatStore((s) => s.forceQueuedMessage);
  const setEditingQueuedMessage = useChatStore(
    (s) => s.setEditingQueuedMessage,
  );
  const saveEditedQueuedMessage = useChatStore(
    (s) => s.saveEditedQueuedMessage,
  );

  const workflowEdit = useNavigationStore((state) => state.workflowEdit);
  const scopeRequest = useMemo(
    () =>
      workflowEdit === undefined
        ? null
        : {
            itemKey: workflowEditAssistantItemKey(workflowEdit),
            locator: (): Promise<WorkflowChatLocator | null> =>
              resolveWorkflowChatLocatorForEditTarget(workflowEdit),
          },
    [workflowEdit],
  );
  const { scopeId, failed } = useWorkflowChatScope(scopeRequest);
  const scopeTarget = useMemo(
    () => (scopeId === null ? null : pipelineAssistantTarget(scopeId)),
    [scopeId],
  );

  const chat = useWorktreeChatRenderState(
    scopeId === null ? null : pipelineAssistantChatKey(scopeId),
    (worktreeChat) => worktreeChat,
  );

  const loadedRef = useRef<string | null>(null);
  const [pickedScopeId, setPickedScopeId] = useState<string | null>(null);
  const chatPicked = scopeId !== null && pickedScopeId === scopeId;
  useEffect(() => {
    if (scopeTarget === null) return;
    let cancelled = false;
    void (async (): Promise<void> => {
      let pluginSelections;
      try {
        const prefs = await window.api.loadPreferences();
        pluginSelections = prefs.pipelineEditorPluginSelections;
      } catch {
        pluginSelections = undefined;
      }
      if (cancelled) return;
      try {
        await useChatStore
          .getState()
          .loadTabsForTarget(
            scopeTarget.projectId,
            scopeTarget.worktreeId,
            pluginSelections ? { pluginSelections } : undefined,
          );
      } catch {
        if (cancelled) return;
        const shown = useNavigationStore.getState().workflowEdit;
        if (
          shown !== undefined &&
          shownWorkflowScopeIdForItem(workflowEditAssistantItemKey(shown)) ===
            scopeTarget.worktreeId
        )
          consumePipelineAssistantNewChatRequest(workflowEditKey(shown));
        setPickedScopeId(scopeTarget.worktreeId);
        return;
      }
      if (cancelled) return;
      loadedRef.current = scopeTarget.worktreeId;
      openPipelineAssistantChat(true, scopeTarget);
      setPickedScopeId(scopeTarget.worktreeId);
    })();
    const handleNewChat = (): void => {
      if (loadedRef.current === scopeTarget.worktreeId) {
        openPipelineAssistantChat(true, scopeTarget);
      }
    };
    window.addEventListener(PIPELINE_ASSISTANT_NEW_CHAT_EVENT, handleNewChat);
    return (): void => {
      cancelled = true;
      window.removeEventListener(
        PIPELINE_ASSISTANT_NEW_CHAT_EVENT,
        handleNewChat,
      );
    };
  }, [scopeTarget]);

  const activeTabId = chat?.activeTabId;
  const activeTab = useMemo(() => {
    if (!chatPicked) return null;
    const found = (chat?.tabs ?? []).find((tab) => tab.id === activeTabId);
    return found && found.kind !== 'file' ? found : null;
  }, [chat?.tabs, activeTabId, chatPicked]);

  const activeTabFocusId = activeTab?.id;
  useEffect(() => {
    if (!activeTabFocusId) return;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement?.closest('[role="tablist"]')) return;
      document.dispatchEvent(new CustomEvent('canopy:focus-chat-input'));
    });
    return (): void => cancelAnimationFrame(frame);
  }, [activeTabFocusId]);

  const transcript = activeTab ? toActiveTranscriptView(activeTab) : null;
  const attachmentChatId = transcript?.messages.some(
    (message) => message.attachmentPaths?.length,
  )
    ? transcript.id
    : null;
  useEffect(() => {
    if (scopeTarget === null || attachmentChatId === null) return;
    let cancelled = false;
    void useWorkspaceItemsStore
      .getState()
      .loadAttachments(
        scopeTarget.projectId,
        scopeTarget.worktreeId,
        () => !cancelled,
      );
    return (): void => {
      cancelled = true;
    };
  }, [attachmentChatId, scopeTarget]);
  const composerTab = activeTab
    ? toActiveComposerView(activeTab, { includeActiveAgentStep: true })
    : null;
  const targetOverride =
    activeTab && scopeTarget
      ? { ...scopeTarget, chatId: activeTab.id }
      : undefined;

  return (
    <Surface
      as="section"
      variant="worktree-panel-group"
      boundary="none"
      extent="content"
      aria-label="Workflow assistant"
      data-testid="pipeline-chat-panel"
      data-placement="start"
      data-title-edge="top"
    >
      <div className="canopy-panel-group-title">
        <CollapsedTitlebarToggle />
        {scopeTarget && chatPicked ? (
          <ChatTabBar
            key={scopeTarget.worktreeId}
            scope={scopeTarget}
            panelTitle
            dragRegion={false}
            dataTestId="pipeline-chat-tabs"
          />
        ) : null}
      </div>

      <div
        data-chat-drop-zone={activeTab ? '' : undefined}
        data-chat-window
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {activeTab ? (
          <ChatContent
            transcript={transcript}
            composerTab={composerTab}
            targetOverride={targetOverride}
            {...((creating || assistantContext) && activeTab
              ? {
                  emptyStateCenter: (
                    <PipelineAssistantStarters
                      onSelectPrompt={(text): void => {
                        const detail: InsertChatTextDetail = {
                          text,
                          targetTabId: activeTab.id,
                        };
                        document.dispatchEvent(
                          new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }),
                        );
                      }}
                      {...(!creating && assistantContext
                        ? { context: assistantContext }
                        : {})}
                    />
                  ),
                  emptyStateCenterPlacement: 'center',
                }
              : {})}
            hideBranchActions
            hidePlanMode
            hideDirectoryPicker
            disableTerminalMode
            disableFileTypeahead
            lockedSkillRefs={REQUIRED_PIPELINE_SKILL_REFS}
            offerNewChatRemoval
            onClearQueuedMessage={(index): void => {
              if (targetOverride) clearQueuedMessage(index, targetOverride);
            }}
            onForceQueuedMessage={(index): void => {
              if (targetOverride)
                forceQueuedMessage(index, targetOverride, {
                  releaseHold: true,
                });
            }}
            onEditQueuedMessage={(index, message): void => {
              if (targetOverride)
                void setEditingQueuedMessage(index, targetOverride, message);
            }}
            onCancelEditQueuedMessage={(): void => {
              if (targetOverride)
                void setEditingQueuedMessage(null, targetOverride);
            }}
            onSaveEditQueuedMessage={(
              index,
              text,
              fileReferences,
              attachmentPaths,
              attachmentPromptContexts,
              inputMode,
              scheduledSendDraft,
              expected,
            ): void => {
              if (!targetOverride) return;
              saveEditedQueuedMessage(
                index,
                text,
                fileReferences,
                attachmentPaths,
                attachmentPromptContexts,
                inputMode,
                scheduledSendDraft,
                targetOverride,
                expected,
              );
            }}
          />
        ) : failed ? (
          <div
            className="flex flex-1 items-center justify-center px-4"
            role="status"
          >
            <EmptyState
              testId="workflow-assistant-unavailable"
              title="Workflow assistant unavailable"
              subtitle="The assistant opens in the workspace that owns this workflow. Switch to that workspace and reopen it. Choose Personal for your own workflows."
            />
          </div>
        ) : scopeId !== null && chatPicked ? (
          <div className="flex flex-1 items-center justify-center px-4">
            <EmptyState
              title="No chat open"
              subtitle="Choose New chat to start a conversation."
            />
          </div>
        ) : null}
      </div>
    </Surface>
  );
}
