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

/*
 * Opens Ledger sources and reference files in the desktop app. Chats and
 * pipeline runs reuse the navigation that automation run history uses, which
 * checks the target still exists before moving the person. A managed
 * delegate's source is its own subagent chat, beside the chat that started
 * it; once that chat is archived, the archived chat opens instead. Nothing
 * opened here starts, resumes or restores anything.
 */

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

/** Opens the existing project or work item named by a Feed work path. */
export async function openLedgerScope(
  scope: LedgerViewScope,
): Promise<LedgerViewOpenResult> {
  // A global (workflow) scope has no project or task to open.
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

  // A scope bound before UUID IDs names its worktree by its old ID.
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

/**
 * An archived worktree chat opens in the worktree tab bar's read-only
 * archive viewer, as Audit Trail opens one, never as a live tab.
 */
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
  // A frame's delay lets the selected worktree's tab bar mount its listener.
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
    // The recorded snapshot shows in the entry itself.
    return { ok: true };
  }
  let destination: AutomationRunDestination;
  if (target.kind === 'pipeline') {
    // At the exact job the agent ran in; the run's page selects a job, not
    // a step or attempt. A global or directory run has no task to open in.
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
  // App Advisor owns its own panel store; its window command reveals the source.
  if (destination.kind === 'app-advisor-chat') return { ok: true };
  if (target.kind === 'chat') {
    if (target.delegationId !== undefined && !target.archived) {
      // The panel takes the delegate's title once its chat's tree loads.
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
      // No group took the panel: the chat that started the delegate shows.
    }
    // Selecting the chat that is already active changes nothing, so the
    // grid is asked to show its panel, which may sit behind the Ledger tab.
    requestChatPanelReveal(target.projectId, target.worktreeId, target.chatId);
  }
  return { ok: true };
}

/** Joins a portable relative path onto a root, refusing to leave it. */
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
    // Main resolves the path and the project's roots through realpath and
    // refuses anything outside them, so a link cannot escape the project.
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
    // The file opens in its worktree's tabs; leave the Feed for that
    // worktree first, or the tab would open out of sight.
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
