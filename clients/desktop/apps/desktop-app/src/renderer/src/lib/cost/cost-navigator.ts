import {
  raiseActionFailure,
  worktreeFailurePlace,
} from '@/stores/actionFailureStore';
import type {
  CanopyCapabilities,
  CostNavigator,
  CostSubagentTarget,
} from '@canopy/app-core';
import type { CostScopeRef } from '@canopy/protocol/cost-view';
import type { SubagentKind } from '@canopy/protocol';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  botChatDestination,
  openAutomationRunDestination,
  type AutomationRunDestination,
} from '@/components/automations/resolveAutomationRunDestination';
import { isArchivedChat, isLiveChat } from '@/lib/chat-archive-status';
import { requestChatPanelReveal } from '@/lib/chatPanelReveal';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { openSubagentChatPanel } from '@/lib/panels/subagent-panel-open';
import {
  useChatStore,
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
} from '@/stores/chatStore';
import { chatCloseRecovery } from '@/stores/chat/revisioned-copy';
import { chatScopeKey } from '@/stores/chat/revisioned-sync';
import { loadChatTranscriptPage } from '@/stores/chat/transcript-pages';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  openCostPanel,
  openSessionBreakdownPanel,
  type CostPanelScope,
} from './open-cost-panels';

const CHAT_UNAVAILABLE = 'That chat is no longer available.';

export function costEntryScope(scope: CostScopeRef): CostPanelScope | null {
  return scope.kind === 'entry'
    ? { projectId: scope.projectId, worktreeId: scope.worktreeId }
    : null;
}

export function subagentKindForCostTarget(
  kind: CostSubagentTarget['kind'],
): SubagentKind {
  switch (kind) {
    case 'claude_task':
      return 'claude-native';
    case 'codex_agent':
      return 'codex-native';
    case 'delegation':
      return 'managed';
  }
}

function showError(scope: CostPanelScope, message: string): void {
  raiseActionFailure(worktreeFailurePlace(scope), {
    source: 'cost-open',
    message,
  });
}

function isCoworkProject(projectId: string): boolean {
  return useProjectsStore
    .getState()
    .projects.some(
      (project) => project.id === projectId && project.type === 'cowork',
    );
}

function chatDestination(
  scope: CostPanelScope,
  chatId: string,
): AutomationRunDestination {
  if (isBotProjectId(scope.projectId)) {
    return botChatDestination(scope.projectId, chatId);
  }
  if (isCoworkProject(scope.projectId)) {
    return { kind: 'cowork-chat', workspaceId: scope.projectId, chatId };
  }
  return {
    kind: 'worktree-chat',
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId,
  };
}

async function openArchivedTranscript(
  scope: CostPanelScope,
  chatId: string,
): Promise<void> {
  if (isCoworkProject(scope.projectId)) {
    const result = await openAutomationRunDestination({
      kind: 'cowork-chat',
      workspaceId: scope.projectId,
      chatId,
    });
    if (!result.ok) showError(scope, result.error);
    return;
  }
  useNavigationStore.getState().navigate('main');
  useChatStore.getState().selectWorktree(scope.projectId, scope.worktreeId);
  requestAnimationFrame(() => {
    window.dispatchEvent(
      new CustomEvent(WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT, {
        detail: { ...scope, chatId },
      }),
    );
  });
}

export async function openCostChat(
  scope: CostPanelScope,
  chatId: string,
): Promise<void> {
  if (!isBotProjectId(scope.projectId)) {
    const chatStore = useChatStore.getState();
    if (!isLiveChat(scope, chatId)) {
      try {
        await chatStore.loadTabsForTarget(scope.projectId, scope.worktreeId);
      } catch {}
    }
    if (!isLiveChat(scope, chatId)) {
      try {
        await useChatStore
          .getState()
          .loadArchivedChats(scope.projectId, scope.worktreeId);
      } catch {}
      const archived = useChatStore
        .getState()
        .archivedChats[`${scope.projectId}/${scope.worktreeId}`]?.find(
          (chat) => chat.chatId === chatId,
        );
      if (archived !== undefined) {
        if (!archived.restorable) {
          await openArchivedTranscript(scope, chatId);
          return;
        }
        try {
          await useChatStore
            .getState()
            .restoreArchivedChat(scope.projectId, scope.worktreeId, chatId);
        } catch (error) {
          showError(scope, chatCloseRecovery(error) ?? CHAT_UNAVAILABLE);
          return;
        }
      }
    }
  }
  const result = await openAutomationRunDestination(
    chatDestination(scope, chatId),
  );
  if (!result.ok) {
    showError(scope, result.error);
    return;
  }
  requestChatPanelReveal(scope.projectId, scope.worktreeId, chatId);
}

async function openSubagentWithRootChat(
  entry: CostPanelScope,
  target: CostSubagentTarget,
): Promise<void> {
  if (
    !isBotProjectId(entry.projectId) &&
    (await isArchivedChat(entry, target.chatId))
  ) {
    await openArchivedTranscript(entry, target.chatId);
    return;
  }
  const tab = useChatStore
    .getState()
    .worktreeChats[chatScopeKey(entry.projectId, entry.worktreeId)]?.tabs.find(
      (candidate) => candidate.id === target.chatId,
    );
  if (tab?.transcript !== undefined && tab.transcriptLoaded !== true) {
    try {
      await loadChatTranscriptPage({
        projectId: entry.projectId,
        worktreeId: entry.worktreeId,
        chatId: target.chatId,
      });
    } catch {}
  }
  await openSubagentChatPanel(entry, {
    rootChatId: target.chatId,
    subagentId: target.subagentId,
    subagentKind: subagentKindForCostTarget(target.kind),
    title: '',
  });
}

function withEntry(
  scope: CostScopeRef,
  run: (entry: CostPanelScope) => Promise<unknown>,
): void {
  const entry = costEntryScope(scope);
  if (entry === null) return;
  void run(entry);
}

const COST_NAVIGATOR_ACTIONS = {
  openPipelineRun: (scope, executionId): void => {
    withEntry(scope, (entry) =>
      openPipelineExecutionFromUi({
        executionId,
        owner: entry,
        target: { entry: 'cost' },
      }),
    );
  },
  openSubagent: (scope, target): void => {
    withEntry(scope, (entry) => openSubagentWithRootChat(entry, target));
  },
  openChat: (scope, chatId): void => {
    withEntry(scope, (entry) => openCostChat(entry, chatId));
  },
  openCostPanel: (scope): void => {
    withEntry(scope, (entry) => openCostPanel(entry));
  },
  openPipelineJob: (scope, executionId, jobId): void => {
    withEntry(scope, (entry) =>
      openPipelineExecutionFromUi({
        executionId,
        owner: entry,
        target: { jobId },
      }),
    );
  },
} satisfies CostNavigator;

export const DESKTOP_COST_NAVIGATOR: CostNavigator = {
  ...COST_NAVIGATOR_ACTIONS,
  openSessionBreakdown: (scope, chatId) => {
    withEntry(scope, (entry) => openSessionBreakdownPanel(entry, chatId));
  },
};

export const DESKTOP_COST_NAVIGATOR_WITHOUT_SESSION_BREAKDOWN: CostNavigator =
  COST_NAVIGATOR_ACTIONS;

export function desktopCostNavigatorFor(
  capabilities: Pick<CanopyCapabilities, 'sessionBreakdown'>,
): CostNavigator {
  return capabilities.sessionBreakdown === true
    ? DESKTOP_COST_NAVIGATOR
    : DESKTOP_COST_NAVIGATOR_WITHOUT_SESSION_BREAKDOWN;
}
