import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import type { LedgerNavigator } from '@canopy/app-core';
import type { LedgerFileRef } from '@canopy/protocol/canopy-core';
import {
  isLedgerTaskViewScope,
  type LedgerTaskViewScope,
  type LedgerViewOpenResult,
  type LedgerViewScope,
  type LedgerViewSourceTarget,
} from '@canopy/protocol/ledger-view';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  botChatDestination,
  openAutomationRunDestination,
  type AutomationRunDestination,
} from '@/components/automations/resolveAutomationRunDestination';
import { requestChatPanelReveal } from '@/lib/chatPanelReveal';
import { openSubagentChatPanel } from '@/lib/panels/subagent-panel-open';
import { useAgentFilePresentationStore } from '@/stores/agentFilePresentationStore';
import {
  useChatStore,
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
} from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

const FILE_UNAVAILABLE = "Couldn't open this file. It may have moved.";
const FILE_OUTSIDE_PROJECT = "This file isn't in this project.";
const CHAT_UNAVAILABLE = 'That chat is no longer available.';
const SCOPE_UNAVAILABLE = 'That project or worktree is no longer available.';

function failed(message: string): LedgerViewOpenResult {
  return { ok: false, message };
}

function isCoworkProject(projectId: string): boolean {
  return useProjectsStore
    .getState()
    .projects.some(
      (project) => project.id === projectId && project.type === 'cowork',
    );
}

export async function openLedgerScope(
  scope: LedgerViewScope,
): Promise<LedgerViewOpenResult> {
  if (!isLedgerTaskViewScope(scope)) return failed(SCOPE_UNAVAILABLE);
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === scope.projectId);
  if (project === undefined) return failed(SCOPE_UNAVAILABLE);

  if (isCoworkProject(scope.projectId)) {
    try {
      const switched = await useStandaloneChatStore
        .getState()
        .switchChatProject(scope.projectId);
      if (!switched) return failed(SCOPE_UNAVAILABLE);

      const standaloneChatStore = useStandaloneChatStore.getState();
      if (
        standaloneChatStore.activeChatProjectId !== scope.projectId ||
        !standaloneChatStore.workEntries.some(
          (entry) => entry.id === scope.worktreeId,
        )
      ) {
        return failed(SCOPE_UNAVAILABLE);
      }
      const selected = await standaloneChatStore.selectWorkEntry(
        scope.worktreeId,
      );
      if (!selected) return failed(SCOPE_UNAVAILABLE);
    } catch {
      return failed(SCOPE_UNAVAILABLE);
    }
    useNavigationStore.getState().navigate('chat');
    return { ok: true };
  }

  const worktree =
    'worktrees' in project
      ? project.worktrees.find((row) =>
          isSavedReferenceOfWorktreeRow(row, scope.worktreeId),
        )
      : undefined;
  if (worktree === undefined) return failed(SCOPE_UNAVAILABLE);
  useNavigationStore.getState().navigate('main');
  useChatStore.getState().selectWorktree(scope.projectId, worktree.uuid);
  return { ok: true };
}

async function openArchivedWorktreeChat(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<LedgerViewOpenResult> {
  const chatStore = useChatStore.getState();
  useNavigationStore.getState().navigate('main');
  chatStore.selectWorktree(projectId, worktreeId);
  try {
    await chatStore.loadTabsForTarget(projectId, worktreeId);
  } catch {
    return failed(CHAT_UNAVAILABLE);
  }
  requestAnimationFrame(() => {
    window.dispatchEvent(
      new CustomEvent(WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT, {
        detail: { projectId, worktreeId, chatId },
      }),
    );
  });
  return { ok: true };
}

function chatDestination(
  target: Extract<LedgerViewSourceTarget, { kind: 'chat' }>,
): AutomationRunDestination {
  if (isBotProjectId(target.projectId)) {
    return {
      ...botChatDestination(target.projectId, target.chatId),
      ...(target.delegationId !== undefined && !target.archived
        ? { delegationId: target.delegationId }
        : {}),
    };
  }
  if (isCoworkProject(target.projectId)) {
    return {
      kind: 'cowork-chat',
      workspaceId: target.projectId,
      chatId: target.chatId,
    };
  }
  return {
    kind: 'worktree-chat',
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  };
}

async function openSource(
  _scope: LedgerViewScope,
  target: LedgerViewSourceTarget,
): Promise<LedgerViewOpenResult> {
  if (target.kind === 'summary') {
    return { ok: true };
  }
  let destination: AutomationRunDestination;
  if (target.kind === 'pipeline') {
    destination = {
      kind: 'pipeline-execution',
      executionId: target.executionId,
      ...(target.projectId === undefined
        ? {}
        : { projectId: target.projectId }),
      ...(target.worktreeId === undefined
        ? {}
        : { worktreeId: target.worktreeId }),
      ...(target.jobId === undefined ? {} : { jobId: target.jobId }),
    };
  } else {
    destination = chatDestination(target);
    if (target.archived && destination.kind === 'worktree-chat') {
      return openArchivedWorktreeChat(
        destination.projectId,
        destination.worktreeId,
        destination.chatId,
      );
    }
  }
  const result = await openAutomationRunDestination(destination);
  if (!result.ok) return failed(result.error);
  if (destination.kind === 'app-advisor-chat') return { ok: true };
  if (target.kind === 'chat') {
    if (target.delegationId !== undefined && !target.archived) {
      const opened = await openSubagentChatPanel(
        { projectId: target.projectId, worktreeId: target.worktreeId },
        {
          rootChatId: target.chatId,
          subagentId: target.delegationId,
          subagentKind: 'managed',
          title: '',
        },
      );
      if (opened.status === 'revealed' || opened.status === 'placed') {
        return { ok: true };
      }
    }
    requestChatPanelReveal(target.projectId, target.worktreeId, target.chatId);
  }
  return { ok: true };
}

function joinWithinRoot(root: string, relativePath: string): string | null {
  const segments: string[] = [];
  for (const segment of relativePath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return null;
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  const windowsRoot = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(root);
  const separator = windowsRoot ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${separator}${segments.join(separator)}`;
}

async function openFile(
  scope: LedgerTaskViewScope,
  file: LedgerFileRef,
): Promise<LedgerViewOpenResult> {
  const target = { projectId: scope.projectId, worktreeId: scope.worktreeId };
  let absolutePath: string | null;
  try {
    const { roots } = await window.api.getFileTreeRoots(target);
    const root = roots.find((candidate) => candidate.repoId === file.rootId);
    if (root === undefined) return failed(FILE_OUTSIDE_PROJECT);
    absolutePath = joinWithinRoot(root.absolutePath, file.path);
  } catch {
    return failed(FILE_UNAVAILABLE);
  }
  if (absolutePath === null) return failed(FILE_OUTSIDE_PROJECT);
  let filename: string;
  try {
    const content = await window.api.readFileContent({
      absolutePath,
      workspaceTarget: target,
    });
    if (content.kind === 'missing' || content.kind === 'unsupported') {
      return failed(FILE_UNAVAILABLE);
    }
    filename = content.filename;
  } catch {
    return failed(FILE_UNAVAILABLE);
  }
  const chatStore = useChatStore.getState();
  if (!isCoworkProject(scope.projectId)) {
    useNavigationStore.getState().navigate('main');
    chatStore.selectWorktree(scope.projectId, scope.worktreeId);
    try {
      await chatStore.loadTabsForTarget(scope.projectId, scope.worktreeId);
    } catch {
      return failed(FILE_UNAVAILABLE);
    }
  }
  const tabId = chatStore.openFileTab({ absolutePath, filename }, target);
  if (tabId === null) return failed(FILE_UNAVAILABLE);
  if (file.startLine !== undefined) {
    useAgentFilePresentationStore
      .getState()
      .present(tabId, { line: file.startLine });
  }
  chatStore.switchTab(tabId, target);
  return { ok: true };
}

export const DESKTOP_LEDGER_NAVIGATOR: LedgerNavigator = {
  openSource,
  openFile,
};
