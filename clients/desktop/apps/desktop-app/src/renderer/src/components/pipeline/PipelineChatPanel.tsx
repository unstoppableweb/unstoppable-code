import { EmptyState, Surface } from '@canopy/ui-shared/components';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { PIPELINE_EDITOR_REQUIRED_SKILL_REF } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import type { WorkflowChatLocator } from '@canopy/desktop-shared/types';
import {
  useChatStore,
  useChatTabRenderState,
  useWorktreeChatRenderState,
} from '@/stores/chatStore';
import { ChatContent } from '@/components/chat/ChatContent';
import { ChatTabBar } from '@/components/chat/ChatTabBar';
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

/**
 * The bundled skill the pipeline-editor assistant always requires. The backend
 * force-injects it into the effective plugin selections server-side regardless
 * of stored selections; the renderer surfaces it here as a locked picker row so
 * the user cannot remove it. `builtin:app` is the bundled-skill source id (see
 * `BUILTIN_SOURCE_ID` on the main process).
 */
const REQUIRED_PIPELINE_SKILL_REFS = [PIPELINE_EDITOR_REQUIRED_SKILL_REF];

interface PipelineChatPanelProps {
  /** A new workflow: an empty chat offers starters. */
  creating?: boolean;
  /**
   * The open saved workflow: an empty chat offers what to ask or change
   * about it (CAN-4319).
   */
  assistantContext?: PipelineAssistantContext;
}

/**
 * Embedded pipeline-editor chat. Reuses the proven `ChatContent` surface bound
 * to the shown item's workflow assistant scope (phase 01g2): the open
 * workflow's or draft's `wf-<uuid>` scope. Multi-tab support comes from
 * `chatStore.worktreeChats` keyed by that scope, and main routes its sends to
 * the pipeline-editor runtime by its project, so the renderer never sets
 * `assistantMode`.
 *
 * Modeled on `StandaloneChatPage` / `AppAdvisorDialog`; the tab strip reuses
 * the shared `ChatTabBar` so it matches the worktree / App Advisor tab UX
 * (provider icons, context menu, drag-reorder, close-last-tab → new-empty-tab)
 * without a mirror store.
 */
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

  // Hydrate the scope's persisted tabs, then pick the composer's chat: a new
  // one when a new or opened workflow asked for it (CAN-4319), else the one
  // it had. `loadTabsForTarget` short-circuits once the slice is hydrated,
  // so remounting the editor is cheap and idempotent.
  const loadedRef = useRef<string | null>(null);
  // No chat shows until one is picked in the resolved scope: a starter or a
  // keystroke must not land in a chat that is about to be replaced.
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
        // Show whatever chat there is rather than none, and drop a new-chat
        // request this edit view can no longer take.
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
    // A workflow opened while the loaded edit view stays mounted.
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
  const activeLastActivityAt = useChatTabRenderState(
    activeTabId && scopeTarget ? { ...scopeTarget, chatId: activeTabId } : null,
    ({ runtime }) => (activeTabId ? runtime?.lastActivityAt : undefined),
  );

  // Focus the composer when the active tab changes (matches the worktree /
  // App Advisor chat surfaces).
  const activeTabFocusId = activeTab?.id;
  useEffect(() => {
    if (!activeTabFocusId) return;
    const frame = requestAnimationFrame(() => {
      // The panel mounts with the Workflows › Pipelines tab, so a keyboard
      // user arrowing through the tabs must keep focus there (CAN-3980).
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
    ? toActiveComposerView(activeTab, {
        includeActiveAgentStep: true,
        lastActivityAt: activeLastActivityAt,
      })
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

      {/* The whole chat takes dropped files (see ChatDropOverlay). */}
      <div
        data-chat-drop-zone={activeTab ? '' : undefined}
        // Chat keeps plain line breaks (see canopy-tokens-core.css).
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
              // The assistant only opens in the workflow editor. A refused
              // scope can also be missing; main deliberately gives both cases
              // the same answer.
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
