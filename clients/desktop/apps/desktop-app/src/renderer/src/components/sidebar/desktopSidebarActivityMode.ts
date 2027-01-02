import { sidebarFailureMeta } from '@/lib/sidebar-failure-toast';
import { useMemo } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
  useSidebarActivityModeStore,
  type SidebarActivityEntry,
  type SidebarActivityChatStatus,
} from '@canopy/app-state';
import {
  snapshotWorkspaceMatchesContext,
  type SidebarActivityHost,
  type SidebarActivityHostInventory,
} from '@canopy/ui-app';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { WorktreeChatBadgeChatRef } from '@canopy/desktop-shared/types';
import { latestChatTurnEnd } from '@canopy/desktop-shared/remote-control/last-turn-end';
import { hasBackgroundWork } from '@canopy/desktop-shared/lib/background-work';
import {
  chatDelegationKey,
  useDelegationActivityStore,
  type DelegationActivityState,
} from '@/stores/delegationActivityStore';
import {
  liveBackgroundTaskKey,
  useLiveBackgroundTaskStore,
  type LiveBackgroundTaskState,
} from '@/stores/liveBackgroundTaskStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import type { ChatState } from '@/stores/chat/state';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useSidebarProjects } from './sidebar-projects';
import {
  getSidebarProjectEntries,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import { openAutomationRunDestination } from '@/components/automations/resolveAutomationRunDestination';
import {
  getSidebarScopingContext,
  useSidebarScopingContext,
} from './useSidebarScopingContext';

interface ActivityChatTab {
  readonly id: string;
  readonly kind?: string;
  readonly unread?: boolean;
}

interface ActivityChatScopes {
  readonly worktreeChats: Readonly<
    Record<
      string,
      {
        readonly tabs: readonly ActivityChatTab[];
        readonly activeTabId: string;
      }
    >
  >;
}

export interface DesktopActivityUnreadState extends ActivityChatScopes {
  readonly persistedWorktreeBadges: Readonly<
    Record<
      string,
      { readonly unreadChats: readonly WorktreeChatBadgeChatRef[] }
    >
  >;
}

export interface DesktopActivityCoworkEntries {
  readonly projectId: string;
  readonly entries: readonly {
    readonly id: string;
    readonly unreadChats?: readonly WorktreeChatBadgeChatRef[];
  }[];
}

function splitScopeKey(
  scopeKey: string,
): { projectId: string; scopeId: string } | null {
  const separator = scopeKey.indexOf('/');
  if (separator < 1 || separator === scopeKey.length - 1) return null;
  return {
    projectId: scopeKey.slice(0, separator),
    scopeId: scopeKey.slice(separator + 1),
  };
}

export function desktopChatScopeActivityKey(
  scopeKey: string,
  chatId: string,
  coworkProjectIds: ReadonlySet<string>,
): string | null {
  const scope = splitScopeKey(scopeKey);
  if (scope === null || chatId === '') return null;
  return coworkProjectIds.has(scope.projectId)
    ? sidebarActivityStandaloneChatKey(scope.projectId, chatId)
    : sidebarActivityWorktreeChatKey(scope.projectId, scope.scopeId, chatId);
}

type ActivityState = Pick<
  ChatState,
  | 'worktreeChats'
  | 'persistedWorktreeBadges'
  | 'pendingQuestions'
  | 'pendingApprovals'
  | 'pendingPlanExits'
>;

export function desktopActivityStatuses(
  state: ActivityState,
  coworkProjectIds: ReadonlySet<string>,
  delegations?: DelegationActivityState['byChat'],
  backgroundTasks?: LiveBackgroundTaskState['byChat'],
): ReadonlyMap<string, SidebarActivityChatStatus> {
  const statuses = new Map<string, SidebarActivityChatStatus>();
  function set(
    scope: string,
    chatId: string,
    status: SidebarActivityChatStatus,
  ): void {
    const key = desktopChatScopeActivityKey(scope, chatId, coworkProjectIds);
    if (key !== null) statuses.set(key, status);
  }
  for (const [scope, badges] of Object.entries(state.persistedWorktreeBadges)) {
    if (state.worktreeChats[scope]) continue;
    for (const chat of badges.approvalChats) set(scope, chat.chatId, 'plan');
  }
  for (const [scope, chats] of Object.entries(state.worktreeChats)) {
    const target = splitScopeKey(scope);
    if (!target) continue;
    const { projectId, scopeId } = target;
    for (const tab of chats.tabs) {
      if (tab.kind !== undefined && tab.kind !== 'chat') continue;
      if (
        tab.pendingPlanExit ||
        (tab.trackedPlanId && tab.trackedPlanReviewStatus === 'pending')
      )
        set(scope, tab.id, 'plan');
      else if (
        tab.status === 'streaming' ||
        hasBackgroundWork(
          delegations?.[chatDelegationKey(projectId, scopeId, tab.id)],
          backgroundTasks?.[liveBackgroundTaskKey(projectId, scopeId, tab.id)]
            ?.liveTasks ?? [],
        )
      )
        set(scope, tab.id, 'working');
      else if (
        tab.status === 'error' ||
        latestChatTurnEnd(tab)?.outcome === 'failed'
      )
        set(scope, tab.id, 'failed');
      else set(scope, tab.id, 'idle');
    }
  }
  for (const pending of Object.values(state.pendingPlanExits))
    set(`${pending.projectId}/${pending.worktreeId}`, pending.chatId, 'plan');
  for (const pending of Object.values(state.pendingApprovals)) {
    if (pending.surface !== 'non-chat')
      set(
        `${pending.projectId}/${pending.worktreeId}`,
        pending.chatId,
        'approval',
      );
  }
  for (const pending of Object.values(state.pendingQuestions)) {
    if (
      pending.answeredAt === undefined &&
      pending.dismissedAt === undefined &&
      pending.answers === undefined
    )
      set(
        `${pending.projectId}/${pending.worktreeId}`,
        pending.chatId,
        'question',
      );
  }
  return statuses;
}

export function desktopUnreadSignature(
  state: DesktopActivityUnreadState,
  cowork: readonly DesktopActivityCoworkEntries[],
  coworkProjectIds: ReadonlySet<string>,
): string {
  const keys: string[] = [];
  for (const [scopeKey, scope] of Object.entries(state.worktreeChats)) {
    for (const tab of scope.tabs) {
      if (tab.unread !== true) continue;
      const key = desktopChatScopeActivityKey(
        scopeKey,
        tab.id,
        coworkProjectIds,
      );
      if (key !== null) keys.push(key);
    }
  }
  for (const [scopeKey, badges] of Object.entries(
    state.persistedWorktreeBadges,
  )) {
    if (state.worktreeChats[scopeKey] !== undefined) continue;
    for (const chat of badges.unreadChats) {
      const key = desktopChatScopeActivityKey(
        scopeKey,
        chat.chatId,
        coworkProjectIds,
      );
      if (key !== null) keys.push(key);
    }
  }
  for (const { projectId, entries } of cowork) {
    for (const entry of entries) {
      if (state.worktreeChats[`${projectId}/${entry.id}`] !== undefined)
        continue;
      for (const chat of entry.unreadChats ?? [])
        keys.push(sidebarActivityStandaloneChatKey(projectId, chat.chatId));
    }
  }
  return keys.sort().join('\n');
}

export function desktopActiveChatKey(
  state: ActivityChatScopes & {
    readonly selectedWorktree: {
      readonly projectId: string;
      readonly worktreeId: string;
    } | null;
  },
  activePage: string,
  coworkProjectIds: ReadonlySet<string>,
): string | null {
  const selected = state.selectedWorktree;
  if (selected === null) return null;
  const cowork = coworkProjectIds.has(selected.projectId);
  if (activePage !== (cowork ? 'chat' : 'main')) return null;
  const scopeKey = `${selected.projectId}/${selected.worktreeId}`;
  const scope = state.worktreeChats[scopeKey];
  if (!scope?.tabs.some((tab) => tab.id === scope.activeTabId)) return null;
  return desktopChatScopeActivityKey(
    scopeKey,
    scope.activeTabId,
    coworkProjectIds,
  );
}

function workspaceContextKey(context: WorkspaceContext | undefined): string {
  return JSON.stringify(
    context === undefined
      ? ['desktop']
      : context.kind === 'organization'
        ? ['desktop', 'organization', context.organizationId]
        : ['desktop', 'personal'],
  );
}

function coworkProjectIdsOf(
  projects: readonly { readonly id: string; readonly type: string }[],
): Set<string> {
  return new Set(
    projects
      .filter((project) => project.type === 'cowork')
      .map((project) => project.id),
  );
}

function coworkEntriesOf(
  coworkProjectIds: ReadonlySet<string>,
): DesktopActivityCoworkEntries[] {
  const standalone = useStandaloneChatStore.getState();
  return Array.from(coworkProjectIds, (projectId) => ({
    projectId,
    entries: getSidebarProjectEntries(standalone, projectId),
  }));
}

export async function loadDesktopSidebarActivityInventory(
  client: CanopyClient,
): Promise<SidebarActivityHostInventory> {
  const snapshot = await client.query('session.snapshot', {
    includeChatSummaries: true,
    compactChats: true,
  });
  const context = getSidebarScopingContext();
  const inventory = {
    workspaces: snapshot.workspaces.filter((workspace) =>
      snapshotWorkspaceMatchesContext(workspace, context),
    ),
    worktrees: snapshot.worktrees,
    standaloneChats: snapshot.standaloneChats,
    chatSummaries: snapshot.chatSummaries,
  };
  for (const workspace of inventory.workspaces) {
    if (workspace.type !== 'cowork') continue;
    const standalone = useStandaloneChatStore.getState();
    if (standalone.activeChatProjectId === workspace.localId)
      await standalone.refreshWorkEntries(workspace.localId);
    else await standalone.loadSidebarProjectEntries(workspace.localId);
  }
  const coworkProjectIds = new Set(
    inventory.workspaces
      .filter((workspace) => workspace.type === 'cowork')
      .map((workspace) => workspace.localId),
  );
  const chat = useChatStore.getState();
  const unread = desktopUnreadSignature(
    chat,
    coworkEntriesOf(coworkProjectIds),
    coworkProjectIds,
  );
  const unreadKeys = new Set(unread === '' ? [] : unread.split('\n'));
  for (const summary of inventory.chatSummaries) {
    if (
      summary.scope !== 'worktree' ||
      summary.hasUnread !== true ||
      summary.workspaceLocalId === undefined ||
      summary.worktreeLocalId === undefined
    )
      continue;
    const scopeKey = `${summary.workspaceLocalId}/${summary.worktreeLocalId}`;
    if (
      chat.worktreeChats[scopeKey] !== undefined ||
      chat.persistedWorktreeBadges[scopeKey] !== undefined
    )
      continue;
    unreadKeys.add(
      sidebarActivityWorktreeChatKey(
        summary.workspaceLocalId,
        summary.worktreeLocalId,
        summary.chatId,
      ),
    );
  }
  return {
    inventory,
    unreadKeys,
  };
}

function reportOpenFailure(
  entry: SidebarActivityEntry,
  message: string,
  caught?: unknown,
): void {
  useGitHubStore.getState().addToast(
    message,
    'error',
    undefined,
    sidebarFailureMeta({
      title: "Couldn't open the chat",
      caught,
      retry: () => openDesktopActivityChat(entry),
    }),
  );
}

function openDesktopActivityChat(entry: SidebarActivityEntry): void {
  void openAutomationRunDestination(
    entry.kind === 'worktree-chat'
      ? {
          kind: 'worktree-chat',
          projectId: entry.workspaceLocalId,
          worktreeId: entry.worktreeLocalId,
          chatId: entry.chatId,
        }
      : {
          kind: 'cowork-chat',
          workspaceId: entry.projectLocalId,
          chatId: entry.chatId,
        },
  )
    .then((result) => {
      if (!result.ok) reportOpenFailure(entry, result.error);
    })
    .catch((error: unknown) => {
      reportRendererConsoleError('Opening an Activity chat failed', { error });
      reportOpenFailure(entry, "It didn't load.", error);
    });
}

function sameActivityInputs(
  previous: ActivityState,
  next: ActivityState,
): boolean {
  if (
    previous.pendingQuestions !== next.pendingQuestions ||
    previous.pendingApprovals !== next.pendingApprovals ||
    previous.pendingPlanExits !== next.pendingPlanExits ||
    previous.persistedWorktreeBadges !== next.persistedWorktreeBadges
  )
    return false;
  if (previous.worktreeChats === next.worktreeChats) return true;
  const keys = Object.keys(next.worktreeChats);
  return (
    keys.length === Object.keys(previous.worktreeChats).length &&
    keys.every((key) => {
      const before = previous.worktreeChats[key];
      const after = next.worktreeChats[key];
      if (before === after) return true;
      if (!before || before.tabs.length !== after.tabs.length) return false;
      return after.tabs.every((tab, index) => {
        const prior = before.tabs[index];
        return (
          prior === tab ||
          (prior.id === tab.id &&
            prior.kind === tab.kind &&
            prior.status === tab.status &&
            prior.unread === tab.unread &&
            prior.pendingPlanExit === tab.pendingPlanExit &&
            prior.trackedPlanId === tab.trackedPlanId &&
            prior.trackedPlanReviewStatus === tab.trackedPlanReviewStatus &&
            prior.lastAcceptedUserMessageId === tab.lastAcceptedUserMessageId &&
            prior.unacceptedTurnEnds === tab.unacceptedTurnEnds &&
            prior.turnEnds === tab.turnEnds)
        );
      });
    })
  );
}

interface DesktopActivitySignals {
  readonly liveChats: ReadonlyMap<string, SidebarActivityChatStatus>;
  readonly unreadKeys: ReadonlySet<string>;
  readonly knownScopes: ReadonlySet<string>;
}

function activitySelector(
  cowork: readonly DesktopActivityCoworkEntries[],
  coworkProjectIds: ReadonlySet<string>,
  delegations: DelegationActivityState['byChat'] | undefined,
  backgroundTasks: LiveBackgroundTaskState['byChat'] | undefined,
): (state: ActivityState) => DesktopActivitySignals {
  let previous: ActivityState | undefined;
  let result: DesktopActivitySignals | undefined;
  return (state: ActivityState): DesktopActivitySignals => {
    const prior = previous;
    previous = state;
    if (result && prior && sameActivityInputs(prior, state)) return result;
    const unread = desktopUnreadSignature(state, cowork, coworkProjectIds);
    result = {
      liveChats: desktopActivityStatuses(
        state,
        coworkProjectIds,
        delegations,
        backgroundTasks,
      ),
      unreadKeys: new Set(unread === '' ? [] : unread.split('\n')),
      knownScopes: new Set([
        ...Object.keys(state.worktreeChats),
        ...Object.keys(state.persistedWorktreeBadges),
      ]),
    };
    return result;
  };
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();

export function useDesktopSidebarActivityHost(
  client: CanopyClient,
): SidebarActivityHost {
  const context = useSidebarScopingContext();
  const sessionKey = workspaceContextKey(context);
  const enabled = useSidebarActivityModeStore((state) => state.enabled);
  const projects = useSidebarProjects();
  const coworkProjectIds = useMemo(
    () => coworkProjectIdsOf(projects),
    [projects],
  );
  const workEntries = useStandaloneChatStore((state) => state.workEntries);
  const sidebarEntriesByProject = useStandaloneChatStore(
    (state) => state.sidebarEntriesByProject,
  );
  const activeChatProjectId = useStandaloneChatStore(
    (state) => state.activeChatProjectId,
  );
  const cowork = useMemo(
    () =>
      Array.from(coworkProjectIds, (projectId) => ({
        projectId,
        entries: getSidebarProjectEntries(
          { workEntries, sidebarEntriesByProject, activeChatProjectId },
          projectId,
        ),
      })),
    [
      activeChatProjectId,
      coworkProjectIds,
      sidebarEntriesByProject,
      workEntries,
    ],
  );
  const delegations = useDelegationActivityStore((state) =>
    enabled ? state.byChat : undefined,
  );
  const backgroundTasks = useLiveBackgroundTaskStore((state) =>
    enabled ? state.byChat : undefined,
  );
  const unseenFailedWorktrees = usePipelineRunsStore((state) =>
    enabled ? state.unseenFailedPipelineWorktreeKeys : undefined,
  );
  const selectActivity = useMemo(
    () =>
      enabled
        ? activitySelector(
            cowork,
            coworkProjectIds,
            delegations,
            backgroundTasks,
          )
        : (): undefined => undefined,
    [enabled, cowork, coworkProjectIds, delegations, backgroundTasks],
  );
  const activity = useChatStore(selectActivity);
  const activePage = useNavigationStore((state) =>
    state.activePage === 'chat' || state.activePage === 'main'
      ? state.activePage
      : 'other',
  );
  const activeChatKey = useChatStore((state) =>
    enabled ? desktopActiveChatKey(state, activePage, coworkProjectIds) : null,
  );
  return useMemo(
    (): SidebarActivityHost => ({
      sessionKey,
      loadInventory: () => loadDesktopSidebarActivityInventory(client),
      unreadKeys: activity?.unreadKeys ?? EMPTY_KEYS,
      liveChats: activity?.liveChats,
      unseenFailedWorktrees,
      knownScopes: activity?.knownScopes,
      activeChatKey,
      onOpenChat: openDesktopActivityChat,
    }),
    [activeChatKey, activity, client, sessionKey, unseenFailedWorktrees],
  );
}
