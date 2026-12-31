import { useEffect } from 'react';
import { useShallow } from 'zustand/shallow';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { isRemoteWindow } from '@/client/relay-call';
import { isReadOnlyAppAdvisorMirrorTarget } from '@/stores/chat/surface';
import { mapWithConcurrency } from '@/stores/chat/utils';
import { useChatStore } from '@/stores/chatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  useChatSidebarStore,
  type ChatSidebarState,
} from '@/stores/chatSidebarStore';

function workingBotScopes(worktrees: ChatSidebarState['worktrees']): string[] {
  const scopes: string[] = [];
  for (const key in worktrees) {
    if (!isBotProjectId(key.slice(0, key.indexOf('/')))) continue;
    if (worktrees[key]?.tabs.some((tab) => tab.status === 'streaming')) {
      scopes.push(key);
    }
  }
  return scopes;
}

export function orchestratorHasUnread(
  worktrees: ChatSidebarState['worktrees'],
  primaryShown: boolean,
): boolean {
  const prefix = `${APP_ADVISOR_PROJECT_ID}/`;
  const primaryKey = `${prefix}${BOT_PRIMARY_SCOPE_ID}`;
  for (const key in worktrees) {
    if (!key.startsWith(prefix)) continue;
    if (!primaryShown && key === primaryKey) continue;
    if (worktrees[key]?.tabs.some((tab) => tab.unread === true)) return true;
  }
  return false;
}

function isBotScopeLoaded(key: string): boolean {
  const sync = useChatStore.getState().chatStateSync[key];
  return (
    sync !== undefined &&
    (sync.phase !== 'refresh_error' || sync.revision !== null)
  );
}

async function trackBotScope(key: string): Promise<void> {
  const slash = key.indexOf('/');
  const projectId = key.slice(0, slash);
  const worktreeId = key.slice(slash + 1);
  if (!isReadOnlyAppAdvisorMirrorTarget(projectId, worktreeId)) return;
  if (isBotScopeLoaded(key)) return;
  const { accountEpoch } = useWorkspaceContextStore.getState();
  await useChatStore
    .getState()
    .hydrateChatScopeRevisioned(projectId, worktreeId, {
      speculative: true,
      stillCurrent: () =>
        useWorkspaceContextStore.getState().accountEpoch === accountEpoch,
    });
}

const SESSION_READS = 4;

export function trackBotScopes(keys: readonly string[]): () => void {
  let cancelled = false;
  const { accountEpoch } = useWorkspaceContextStore.getState();
  void mapWithConcurrency([...keys], SESSION_READS, async (key) => {
    if (
      cancelled ||
      useWorkspaceContextStore.getState().accountEpoch !== accountEpoch
    )
      return;
    await trackBotScope(key);
  }).catch(reportClientAppError);
  return () => {
    cancelled = true;
  };
}

async function trackWorkingBotChats(
  projectId: string,
  worktreeIds: string[],
  cancelled: () => boolean,
): Promise<boolean> {
  let answered = true;
  await mapWithConcurrency(
    worktreeIds,
    SESSION_READS,
    async (worktreeId): Promise<void> => {
      if (cancelled()) return;
      try {
        const { activeChatIds } = await window.api.chat.activeSessions({
          projectId,
          worktreeId,
        });
        if (!cancelled() && activeChatIds.length > 0)
          void trackBotScope(`${projectId}/${worktreeId}`);
      } catch (error) {
        if (answered) reportClientAppError(error);
        answered = false;
      }
    },
  );
  return answered;
}

async function trackBotProject(
  projectId: string,
  cancelled: () => boolean,
): Promise<boolean> {
  if (cancelled() || !isBotProjectId(projectId)) return true;
  void trackBotScope(`${projectId}/${BOT_PRIMARY_SCOPE_ID}`);
  try {
    const { entries } = await window.api.workEntries.list({ projectId });
    if (cancelled()) return true;
    const others: string[] = [];
    for (const { id, unreadChats } of entries) {
      const key = `${projectId}/${id}`;
      if ((unreadChats?.length ?? 0) > 0) void trackBotScope(key);
      else if (id !== BOT_PRIMARY_SCOPE_ID && !isBotScopeLoaded(key))
        others.push(id);
    }
    return await trackWorkingBotChats(projectId, others, cancelled);
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

function askAgainOnReconnect(ask: () => Promise<boolean>): () => void {
  let stopped = false;
  let answered = true;
  let lost = false;
  let asking = false;
  let connectedWhileAsking = false;
  const run = async (): Promise<void> => {
    asking = true;
    lost = false;
    connectedWhileAsking = false;
    answered = await ask();
    asking = false;
    if (connectedWhileAsking) runIfOwed();
  };
  const runIfOwed = (): void => {
    if (!stopped && (lost || !answered)) void run();
  };
  const service = window.api?.backgroundService;
  const unsubscribe =
    !service || isRemoteWindow()
      ? undefined
      : service.onStatusChanged(({ state }) => {
          if (state !== 'ok') {
            lost = true;
            connectedWhileAsking = false;
          } else if (asking) connectedWhileAsking = true;
          else runIfOwed();
        });
  void run();
  return (): void => {
    stopped = true;
    unsubscribe?.();
  };
}

export function useBotProjectsTracked(projectIds: string): void {
  const accountEpoch = useWorkspaceContextStore((state) => state.accountEpoch);
  useEffect(() => {
    if (projectIds === '') return undefined;
    let stopped = false;
    const cancelled = (): boolean =>
      stopped ||
      useWorkspaceContextStore.getState().accountEpoch !== accountEpoch;
    const stop = askAgainOnReconnect(async () => {
      const answers = await Promise.all(
        projectIds
          .split(',')
          .map((projectId) => trackBotProject(projectId, cancelled)),
      );
      return answers.every(Boolean);
    });
    return (): void => {
      stopped = true;
      stop();
    };
  }, [accountEpoch, projectIds]);
}

export function useBotChatsTracked(): void {
  const working = useChatSidebarStore(
    useShallow((state) => workingBotScopes(state.worktrees)),
  );
  useEffect(() => trackBotScopes(working), [working]);
  useBotProjectsTracked(APP_ADVISOR_PROJECT_ID);
}
