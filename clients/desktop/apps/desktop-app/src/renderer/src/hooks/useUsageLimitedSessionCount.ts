import { useEffect, useMemo, useState } from 'react';
import type {
  UsageLimitedChatGroup,
  UsageLimitedSessionGroup,
  UsageLimitedSessionItem,
} from '@canopy/desktop-shared/types';
import { excludeScheduledResumeSessions } from '@/lib/interruptedSessions';
import { useScheduledResumeAutomations } from '@/hooks/useScheduledResumeAutomations';
import { useResumeQueueStore } from '@/stores/resumeQueueStore';
import { useUsageLimitResumePromptStore } from '@/stores/usageLimitResumePromptStore';

type UsageLimitedSessionsProvider = 'claude' | 'codex' | null;

export interface UsageLimitedSessionEntry {
  readonly session: UsageLimitedSessionItem;
  readonly workspaceName: string;
  readonly workspaceId?: string;
}

export interface UsageLimitedSessionsSnapshot {
  readonly status: 'idle' | 'loaded' | 'error';
  readonly sessions: readonly UsageLimitedSessionEntry[];
  readonly count: number;
}

const IDLE_SNAPSHOT: UsageLimitedSessionsSnapshot = {
  status: 'idle',
  sessions: [],
  count: 0,
};

const ERROR_SNAPSHOT: UsageLimitedSessionsSnapshot = {
  status: 'error',
  sessions: [],
  count: 0,
};

type RegistryListing =
  | { readonly status: 'idle' }
  | { readonly status: 'loaded'; readonly groups: UsageLimitedSessionGroup[] }
  | { readonly status: 'error' };

const IDLE_LISTING: RegistryListing = { status: 'idle' };

function loadedSnapshot(
  sessions: UsageLimitedSessionEntry[],
): UsageLimitedSessionsSnapshot {
  return { status: 'loaded', sessions, count: sessions.length };
}

function entriesFromSessionGroups(
  groups: UsageLimitedSessionGroup[],
): UsageLimitedSessionEntry[] {
  return groups.flatMap((group) =>
    group.sessions.map((session) => ({
      session,
      workspaceName: group.workspaceName,
      workspaceId: group.workspaceId,
    })),
  );
}

function sessionGroupsFromChatGroups(
  groups: UsageLimitedChatGroup[],
): UsageLimitedSessionGroup[] {
  return groups.map((group) => ({
    groupId: group.workspaceId,
    groupKind: 'workspace',
    workspaceId: group.workspaceId,
    workspaceName: group.workspaceName,
    workspaceType: group.workspaceType,
    workspaceColor: group.workspaceColor,
    sessions: group.chats.map((chat) => ({ ...chat, kind: 'chat' as const })),
  }));
}

export function useUsageLimitedSessions(
  provider: UsageLimitedSessionsProvider,
  nowMs: number,
): UsageLimitedSessionsSnapshot {
  const [state, setState] = useState<{
    provider: UsageLimitedSessionsProvider;
    listing: RegistryListing;
  }>({ provider, listing: IDLE_LISTING });
  const resumeModalOpen = useUsageLimitResumePromptStore((s) => s.isOpen);
  const resumeQueueRevision = useResumeQueueStore((s) => s.snapshot?.revision);
  const {
    activities,
    settled: automationsSettled,
    loading: automationsLoading,
    retry: retryAutomations,
  } = useScheduledResumeAutomations(true);
  const automationsReady = automationsSettled && !automationsLoading;

  useEffect(() => {
    retryAutomations();
  }, [nowMs, retryAutomations]);

  useEffect(() => {
    if (resumeModalOpen) {
      return;
    }
    const api = window.api;
    const listSessions =
      api && typeof api.listUsageLimitedIdleSessions === 'function'
        ? api.listUsageLimitedIdleSessions
        : undefined;
    const listChats =
      api && typeof api.listUsageLimitedIdleChats === 'function'
        ? api.listUsageLimitedIdleChats
        : undefined;
    if (!listSessions && !listChats) {
      return;
    }
    let cancelled = false;
    void (async (): Promise<void> => {
      let next: RegistryListing;
      try {
        if (listSessions) {
          const groups = await listSessions(
            provider ? { provider } : { resumeReason: 'app_shutdown' },
          );
          next = { status: 'loaded', groups };
        } else if (listChats && provider) {
          next = {
            status: 'loaded',
            groups: sessionGroupsFromChatGroups(await listChats({ provider })),
          };
        } else {
          next = { status: 'loaded', groups: [] };
        }
      } catch {
        next = { status: 'error' };
      }
      if (!cancelled) {
        setState({ provider, listing: next });
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [provider, nowMs, resumeModalOpen, resumeQueueRevision]);

  const listing = state.provider === provider ? state.listing : IDLE_LISTING;
  return useMemo(() => {
    if (listing.status === 'error') return ERROR_SNAPSHOT;
    if (listing.status === 'idle' || !automationsReady) return IDLE_SNAPSHOT;
    return loadedSnapshot(
      entriesFromSessionGroups(
        excludeScheduledResumeSessions(listing.groups, activities, nowMs),
      ),
    );
  }, [listing, automationsReady, activities, nowMs]);
}

export function useUsageLimitedSessionCount(
  provider: UsageLimitedSessionsProvider,
  nowMs: number,
): number {
  return useUsageLimitedSessions(provider, nowMs).count;
}
