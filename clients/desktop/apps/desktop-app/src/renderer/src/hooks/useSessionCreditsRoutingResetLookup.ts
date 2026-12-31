import { useCallback, useEffect, useRef } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  nextUsageLimitResumeCheckAt,
  USAGE_RESUME_EXPIRY_MS,
} from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import type {
  AgentProviderType,
  AgentUsageOverview,
  AiCreditsRoutingState,
  NativeAccountProvider,
} from '@canopy/desktop-shared/types';
import { classifyProviderUsageSnapshot } from '@/lib/providerLimitSnapshot';
import { scheduleAt } from '@/lib/scheduleAt';
import { useChatStore } from '@/stores/chatStore';
import { useObservabilityStore } from '@/stores/observabilityStore';

const MIN_RECHECK_MS = 60_000;

interface ReadOutcome {
  usage?: AgentUsageOverview;
  retryAt?: string;
}

interface LookupRecord {
  key: string;
  remembered: AgentProviderType | undefined;
  provider: NativeAccountProvider | null | undefined;
  firstReadSettled: boolean;
  nextCheckAt: number | undefined;
  inFlight: Promise<ReadOutcome> | undefined;
  done: boolean;
}

function isNativeAccountProvider(
  provider: AgentProviderType,
): provider is NativeAccountProvider {
  return provider === 'claude' || provider === 'codex';
}

function replaceChatRecord(
  records: Map<string, LookupRecord>,
  chatId: string,
  record: LookupRecord,
): void {
  for (const key of records.keys()) {
    if (key.startsWith(`${chatId}:`)) records.delete(key);
  }
  records.set(record.key, record);
}

function createRecord(key: string): LookupRecord {
  return {
    key,
    remembered: undefined,
    provider: undefined,
    firstReadSettled: false,
    nextCheckAt: undefined,
    inFlight: undefined,
    done: false,
  };
}

function nextCheckAfter(
  activatedAt: number,
  now: number,
  retryAt: string | undefined,
): number | undefined {
  const expiresAt = activatedAt + USAGE_RESUME_EXPIRY_MS;
  if (now >= expiresAt) return undefined;
  const suggested = Date.parse(
    nextUsageLimitResumeCheckAt({
      now,
      createdAt: activatedAt,
      ...(retryAt !== undefined ? { retryAt } : {}),
    }),
  );
  const at =
    Number.isFinite(suggested) && suggested > now + MIN_RECHECK_MS
      ? suggested
      : now + MIN_RECHECK_MS;
  return at > expiresAt ? undefined : at;
}

export interface SessionCreditsRoutingResetLookupInput {
  routing: AiCreditsRoutingState | undefined;
  inEffect: boolean;
  subscriptionUsable: boolean;
  bannerProvider: AgentProviderType | undefined;
  billedProvider: NativeAccountProvider | undefined;
  model: string | undefined;
  target: { projectId: string; worktreeId: string; chatId: string } | null;
  live: boolean;
}

export function useSessionCreditsRoutingResetLookup(
  input: SessionCreditsRoutingResetLookupInput,
): {
  rememberLimitProvider: (
    chatId: string,
    activatedAt: number,
    provider: AgentProviderType | undefined,
  ) => void;
} {
  const {
    routing,
    inEffect,
    subscriptionUsable,
    bannerProvider,
    billedProvider,
    model,
    target,
    live,
  } = input;
  const recordsRef = useRef(new Map<string, LookupRecord>());

  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  const activatedAt = routing?.activatedAt;
  const enabled =
    routing?.active === true &&
    routing.scope === 'session' &&
    routing.resetsAt === undefined &&
    inEffect &&
    subscriptionUsable &&
    target !== null &&
    live;

  const rememberLimitProvider = useCallback(
    (
      routedChatId: string,
      activated: number,
      provider: AgentProviderType | undefined,
    ): void => {
      const key = `${routedChatId}:${activated}`;
      const records = recordsRef.current;
      const current = records.get(key);
      if (current !== undefined) {
        if (current.provider === undefined) {
          current.remembered = provider ?? current.remembered;
        }
        return;
      }
      replaceChatRecord(records, routedChatId, {
        ...createRecord(key),
        remembered: provider,
      });
    },
    [],
  );

  useEffect(() => {
    if (
      !enabled ||
      activatedAt === undefined ||
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
    ) {
      return;
    }
    const key = `${chatId}:${activatedAt}`;
    let current = recordsRef.current.get(key);
    if (current === undefined) {
      current = createRecord(key);
      replaceChatRecord(recordsRef.current, chatId, current);
    }
    const record = current;
    if (record.done) return;

    if (record.provider === undefined) {
      const limitProvider = record.remembered ?? bannerProvider;
      const resolved = limitProvider ?? billedProvider;
      if (resolved === undefined) return;
      record.provider = isNativeAccountProvider(resolved) ? resolved : null;
    }
    const provider = record.provider;
    if (provider === null) return;
    const classifyModel = provider === billedProvider ? model : undefined;
    const chatTarget = { projectId, worktreeId, chatId };

    let cancelled = false;
    let disposeTimer: (() => void) | undefined;
    let lastHandled: AgentUsageOverview | undefined;

    const stopTimer = (): void => {
      disposeTimer?.();
      disposeTimer = undefined;
    };

    const apply = (usage: AgentUsageOverview): boolean => {
      if (cancelled || record.done) return record.done;
      lastHandled = usage;
      const now = Date.now();
      let resetAt: number | undefined;
      try {
        const value = classifyProviderUsageSnapshot(
          usage,
          provider,
          now,
          classifyModel,
        );
        if (value.kind === 'limited') resetAt = value.resetAt;
      } catch (error) {
        reportClientAppError(error);
      }
      if (resetAt === undefined || !Number.isFinite(resetAt) || resetAt <= now)
        return false;
      record.done = true;
      stopTimer();
      useChatStore
        .getState()
        .setAiCreditsRoutingResetsAt(
          { resetsAt: resetAt, activatedAt },
          chatTarget,
        );
      return true;
    };

    const startRead = (): Promise<ReadOutcome> => {
      if (record.inFlight) return record.inFlight;
      const read = useObservabilityStore
        .getState()
        .refreshProviderUsageSnapshot(provider)
        .then(
          (usage): ReadOutcome => {
            const retryAt = usage.providers.find(
              (summary) => summary.provider === provider,
            )?.errorInfo?.retryAt;
            return retryAt !== undefined ? { usage, retryAt } : { usage };
          },
          (error: unknown): ReadOutcome => {
            reportClientAppError(error);
            return {};
          },
        )
        .then((outcome) => {
          record.inFlight = undefined;
          record.firstReadSettled = true;
          record.nextCheckAt = nextCheckAfter(
            activatedAt,
            Date.now(),
            outcome.retryAt,
          );
          return outcome;
        });
      record.inFlight = read;
      return read;
    };

    const armNextCheck = (): void => {
      stopTimer();
      const at = record.nextCheckAt;
      if (at === undefined) return;
      disposeTimer = scheduleAt(at, () => {
        disposeTimer = undefined;
        void runRead();
      });
    };

    const runRead = async (): Promise<void> => {
      if (cancelled || record.done) return;
      const outcome = await startRead();
      if (cancelled || record.done) return;
      if (
        outcome.usage &&
        outcome.usage !== lastHandled &&
        apply(outcome.usage)
      )
        return;
      armNextCheck();
    };

    const unsubscribe = useObservabilityStore.subscribe((state) => {
      if (!record.firstReadSettled || state.usage === lastHandled) return;
      apply(state.usage);
    });

    if (!record.firstReadSettled) {
      void runRead();
    } else if (!apply(useObservabilityStore.getState().usage)) {
      if (record.inFlight) void runRead();
      else armNextCheck();
    }

    return (): void => {
      cancelled = true;
      stopTimer();
      unsubscribe();
    };
  }, [
    enabled,
    activatedAt,
    bannerProvider,
    billedProvider,
    model,
    projectId,
    worktreeId,
    chatId,
  ]);

  return { rememberLimitProvider };
}
