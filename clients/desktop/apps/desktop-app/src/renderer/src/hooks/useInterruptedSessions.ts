import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ScheduledActivity,
  UsageLimitedSessionGroup,
} from '@canopy/desktop-shared/types';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useScheduledResumeAutomations } from '@/hooks/useScheduledResumeAutomations';
import { useUsageLimitResumePromptStore } from '@/stores/usageLimitResumePromptStore';
import {
  resumeQueueProgress,
  useResumeQueueStore,
} from '@/stores/resumeQueueStore';
import {
  EMPTY_INTERRUPTED_SESSIONS,
  excludeScheduledResumeSessions,
  summarizeInterruptedSessions,
  resolveInterruptedSessionProviders,
  type InterruptedSessionsSummary,
} from '@/lib/interruptedSessions';
import { pollWhileDocumentVisible } from '@/lib/poll-while-document-visible';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { usageLimitedSessionWorkspaceId } from '@/components/usage-limit/usageLimitResumeScope';

const REFRESH_INTERVAL_MS = 30_000;
const READINESS_CLOCK_MS = 30_000;
const RETURN_REFRESH_WINDOW_MS = 1_000;
const ALL_WORKSPACES = (): boolean => true;

interface ListingState {
  inFlight: boolean;
  requested: boolean;
  refresh: (() => void) | null;
}

interface Listing {
  contextKey: string;
  groups: UsageLimitedSessionGroup[];
  snapshot: string;
  evaluatedAt: number;
}

function scheduledTimePassed(
  activities: readonly ScheduledActivity[],
  since: number,
  now: number,
): boolean {
  return activities.some((activity) => {
    if (!activity.nextRunAt) return false;
    const next = new Date(activity.nextRunAt).getTime();
    return next > since && next <= now;
  });
}

function summaryIdentity(summary: InterruptedSessionsSummary): string {
  return `${summary.signature}\n${JSON.stringify(summary.readiness)}\n${JSON.stringify(summary.sessions)}`;
}

function scopeGroupsToContext(
  groups: UsageLimitedSessionGroup[],
  isWorkspaceInContext: (workspaceId: string) => boolean,
): UsageLimitedSessionGroup[] {
  return groups
    .map((group) => ({
      ...group,
      sessions: group.sessions.filter((session) => {
        const workspaceId = usageLimitedSessionWorkspaceId(
          session,
          group.workspaceId,
        );
        return workspaceId === undefined || isWorkspaceInContext(workspaceId);
      }),
    }))
    .filter((group) => group.sessions.length > 0);
}

export function useInterruptedSessions(
  active: boolean,
  isWorkspaceInContext: (workspaceId: string) => boolean = ALL_WORKSPACES,
): InterruptedSessionsSummary {
  const context = useSidebarScopingContext();
  const generation = useWorkspaceContextStore(
    (state) => state.appliedGeneration,
  );
  const contextKey = context
    ? `${serializeWorkspaceContext(context)}:${generation}`
    : 'all';
  const [listed, setListed] = useState<Listing | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasSessions = listed !== null && listed.groups.length > 0;
  const usage = useObservabilityStore((state) =>
    hasSessions ? state.usage : undefined,
  );
  const [stableSummary, setStableSummary] =
    useState<InterruptedSessionsSummary>(EMPTY_INTERRUPTED_SESSIONS);
  const listing = useRef<ListingState>({
    inFlight: false,
    requested: false,
    refresh: null,
  });
  const resumeModalOpen = useUsageLimitResumePromptStore((s) => s.isOpen);
  const processedResumes = useResumeQueueStore((state) =>
    state.snapshot ? resumeQueueProgress(state.snapshot).processed : 0,
  );
  const {
    activities,
    settled: automationsSettled,
    loading: automationsLoading,
    retry: retryAutomations,
  } = useScheduledResumeAutomations(active);
  const automationsReady = automationsSettled && !automationsLoading;

  useEffect(() => {
    if (!active || resumeModalOpen) {
      return;
    }
    const api = window.api;
    const listSessions =
      api && typeof api.listUsageLimitedIdleSessions === 'function'
        ? api.listUsageLimitedIdleSessions
        : undefined;
    if (!listSessions) {
      return;
    }
    const shared = listing.current;
    let cancelled = false;
    const refresh = (): void => {
      if (shared.inFlight) {
        shared.requested = true;
        return;
      }
      shared.inFlight = true;
      void (async (): Promise<void> => {
        try {
          const groups = await resolveInterruptedSessionProviders(
            await listSessions({}),
          );
          if (cancelled) return;
          const snapshot = JSON.stringify(groups);
          setListed((previous) => {
            const now = Date.now();
            return previous?.contextKey === contextKey &&
              previous.snapshot === snapshot &&
              !scheduledTimePassed(
                useAutomationsStore.getState().activities,
                previous.evaluatedAt,
                now,
              )
              ? previous
              : { groups, snapshot, evaluatedAt: now, contextKey };
          });
        } catch {
        } finally {
          shared.inFlight = false;
          if (shared.requested) {
            shared.requested = false;
            shared.refresh?.();
          }
        }
      })();
    };
    const refreshWithAutomations = (): void => {
      retryAutomations();
      refresh();
    };
    shared.refresh = refresh;
    refresh();
    let lastReturnAt = Number.NEGATIVE_INFINITY;
    const refreshOnReturn = (): void => {
      const now = performance.now();
      if (now - lastReturnAt < RETURN_REFRESH_WINDOW_MS) return;
      lastReturnAt = now;
      refreshWithAutomations();
    };
    const stopPolling = pollWhileDocumentVisible(
      refreshWithAutomations,
      REFRESH_INTERVAL_MS,
      refreshOnReturn,
    );
    window.addEventListener('focus', refreshOnReturn);
    return (): void => {
      cancelled = true;
      if (shared.refresh === refresh) shared.refresh = null;
      stopPolling();
      window.removeEventListener('focus', refreshOnReturn);
    };
  }, [
    active,
    resumeModalOpen,
    processedResumes,
    isWorkspaceInContext,
    contextKey,
    retryAutomations,
  ]);

  useEffect(() => {
    if (!active || !hasSessions) return;
    void useObservabilityStore
      .getState()
      .initialize()
      .catch(() => undefined);
  }, [active, hasSessions]);

  useEffect(() => {
    if (!active || !hasSessions) return;
    setNowMs(Date.now());
    return pollWhileDocumentVisible(
      () => setNowMs(Date.now()),
      READINESS_CLOCK_MS,
    );
  }, [active, hasSessions]);

  const summary = useMemo(
    () =>
      listed === null ||
      listed.contextKey !== contextKey ||
      !automationsReady ||
      !hasSessions
        ? EMPTY_INTERRUPTED_SESSIONS
        : summarizeInterruptedSessions(
            excludeScheduledResumeSessions(
              scopeGroupsToContext(listed.groups, isWorkspaceInContext),
              activities,
              Date.now(),
            ),
            usage,
            nowMs,
          ),
    [
      listed,
      isWorkspaceInContext,
      automationsReady,
      activities,
      contextKey,
      hasSessions,
      usage,
      nowMs,
    ],
  );
  const summaryKey = summaryIdentity(summary);
  if (automationsReady && summaryKey !== summaryIdentity(stableSummary)) {
    setStableSummary(summary);
  }
  return summaryKey === summaryIdentity(stableSummary)
    ? stableSummary
    : summary;
}
