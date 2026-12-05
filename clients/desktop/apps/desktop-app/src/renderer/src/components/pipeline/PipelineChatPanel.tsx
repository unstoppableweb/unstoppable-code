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
import { TitlebarIconButton } from '@canopy/ui-shared/components';
import { ChevronRightMediumIcon as AppCatalogChevronRightMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import { PipelineAssistantStarters } from './PipelineAssistantStarters';
import { PipelineAssistantTabStrip } from './PipelineAssistantTabStrip';
import type { PipelineAssistantContext } from './pipelineAssistantSuggestions';
import {
  LIBRARY_ASSISTANT_ITEM_KEY,
  LIBRARY_ASSISTANT_LOCATOR,
  pipelineAssistantChatKey,
  pipelineAssistantTarget,
  workflowEditAssistantItemKey,
} from './pipelineAssistantScope';
import { useWorkflowChatScope } from './useWorkflowChatScope';
import { resolveWorkflowChatLocatorForEditTarget } from './workflowChatLocator';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';
import { useNavigationStore } from '@/stores/navigationStore';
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
  /**
   * Collapse the list's drawer (owned by the page so width/visibility
   * persist). The edit view's assistant always shows, so it has none.
   */
  onCollapse?: () => void;
  /**
   * The edge the panel sits on: `end` beside the Workflows list, `start` in
   * an open workflow's edit view (CAN-4319), where the chat leads in its own
   * card.
   */
  placement?: 'start' | 'end';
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
 * workflow's or draft's `wf-<uuid>` scope in an edit view, the owner's
 * Library scope beside the list. Multi-tab support comes from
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
  onCollapse,
  placement = 'end',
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

  // Phase 01g2: the shown workflow's or draft's own scope in an edit view,
  // the owner's Library scope beside the list. Nothing shows until main
  // resolves it for the owner selected now.
  const workflowEdit = useNavigationStore((state) => state.workflowEdit);
  const scopeRequest = useMemo(
    () =>
      placement === 'start'
        ? workflowEdit === undefined
          ? null
          : {
              itemKey: workflowEditAssistantItemKey(workflowEdit),
              locator: (): Promise<WorkflowChatLocator | null> =>
                resolveWorkflowChatLocatorForEditTarget(workflowEdit),
            }
        : {
            itemKey: LIBRARY_ASSISTANT_ITEM_KEY,
            locator: (): Promise<WorkflowChatLocator | null> =>
              Promise.resolve(LIBRARY_ASSISTANT_LOCATOR),
          },
    [placement, workflowEdit],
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
  // so re-mounting the drawer is cheap and idempotent.
  const loadedRef = useRef<string | null>(null);
  // Placement remounts the panel, so this stays what it mounted with.
  const editViewRef = useRef(placement === 'start');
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
        if (editViewRef.current) consumePipelineAssistantNewChatRequest();
        if (!cancelled) setPickedScopeId(scopeTarget.worktreeId);
        return;
      }
      if (cancelled) return;
      loadedRef.current = scopeTarget.worktreeId;
      openPipelineAssistantChat(editViewRef.current, scopeTarget);
      setPickedScopeId(scopeTarget.worktreeId);
    })();
    // A workflow opened while the loaded edit view stays mounted.
    const handleNewChat = (): void => {
      if (loadedRef.current === scopeTarget.worktreeId && editViewRef.current) {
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

  const inEditView = placement === 'start';
  return (
    <Surface
      as="section"
      variant={inEditView ? 'worktree-panel-group' : 'panel'}
      boundary={inEditView ? 'none' : 'left'}
      extent={inEditView ? 'content' : 'parent'}
      aria-label="Workflow assistant"
      data-testid="pipeline-chat-panel"
      // In the edit view the assistant is a panel card like a worktree's
      // (CAN-4319): the panel group frame, its tab row on top. Beside the
      // list it is a bordered drawer with a titled header.
      className={inEditView ? undefined : 'flex min-h-0 w-full flex-col'}
      data-placement={placement}
      // The tab row reads as part of the card, as a worktree chat's does
      // above a conversation's start.
      {...(inEditView ? { 'data-title-edge': 'top' } : {})}
    >
      {inEditView ? (
        <PipelineAssistantTabStrip scopeId={scopeId} />
      ) : (
        <>
          {/* This header sits in the top 40px band that `App.tsx` paints as
              an OS window-drag rect (`app-main-titlebar-drag-region`, which
              spans the whole main shell including this drawer column).
              app-region hit testing ignores z-order, so `electron-no-drag` on
              the button is load-bearing (`TitlebarIconButton` carries it):
              without it the collapse control receives a window drag instead
              of a click for real mice. Playwright's synthetic clicks bypass
              app-region, so only a computed-region assertion catches this.
              The title keeps dragging the window, matching the band beside
              it. */}
          <Surface
            variant="section"
            boundary="bottom"
            extent="portal-toolbar"
            padding="toolbar-compact"
            className="flex shrink-0 items-center justify-between"
          >
            <span className="select-none text-s font-semibold fg-primary">
              Workflow Assistant
            </span>
            {onCollapse ? (
              <TitlebarIconButton
                icon={AppCatalogChevronRightMediumIcon}
                iconSize={14}
                onClick={onCollapse}
                aria-label="Hide workflow assistant"
                data-testid="pipeline-chat-collapse"
              />
            ) : null}
          </Surface>

          {/* Reuse the shared chat tab bar (provider icons, right-click
              context menu with pin / close-others, drag-reorder, and
              close-last-tab → new-empty-tab) bound to the pipeline-editor
              sentinel scope. `dragRegion={false}` keeps the embedded strip
              from acting as a window-drag handle. */}
          {scopeTarget ? (
            <ChatTabBar
              scope={scopeTarget}
              dragRegion={false}
              dataTestId="pipeline-chat-tabs"
            />
          ) : null}
        </>
      )}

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
                      tabId={activeTab.id}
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
              subtitle={
                inEditView
                  ? // A refused scope can also be missing. Main deliberately
                    // gives both cases the same answer.
                    'The assistant opens in the workspace that owns this workflow. Switch to that workspace and reopen it. Choose Personal for your own workflows.'
                  : 'Reopen the workflow assistant to try again.'
              }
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
