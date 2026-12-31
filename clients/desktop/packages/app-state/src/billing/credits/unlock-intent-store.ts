import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import type { ModelLibraryUnlockSource } from '@canopy/protocol/billing';
import type { CreditsBalanceReading, CreditsScopeRequest } from './types';

export interface PendingModelUnlockIntent {
  readonly requestId: string;
  readonly accountId: string;
  readonly owner: string;
  readonly chatId: string | null;
  readonly scope?: CreditsScopeRequest;
  readonly modelId: string | null;
  readonly startedAt: number;
  readonly source?: ModelLibraryUnlockSource;
  readonly startingBalance?: CreditsBalanceReading;
}

export type ModelUnlockPhase =
  | 'waiting'
  | 'timed-out'
  | 'applying'
  | 'unlocked'
  | 'apply-failed';

export interface ModelUnlockAccessRead {
  readonly accountKey: string | null;
  readonly access: ModelLibraryAccess | undefined;
  readonly authoritative: boolean;
  readonly ownerKey?: string;
}

export interface ModelUnlockIntentHandlers {
  readonly apply?: () => Promise<boolean>;
  readonly isStillWanted?: () => boolean;
  readonly resolveOwner?: () => Promise<string | null>;
  readonly refreshAccess?: () => Promise<ModelUnlockAccessRead | null>;
}

export interface ModelUnlockIntentState {
  readonly intent: PendingModelUnlockIntent | null;
  readonly phase: ModelUnlockPhase | null;
}

export const MODEL_UNLOCK_POLL_INTERVAL_MS = 3_000;
export const MODEL_UNLOCK_POLL_MAX_MS = 10 * 60_000;
export const MODEL_UNLOCK_POLL_MAX_BACKOFF_MS = 30_000;

export type ModelUnlockCheckOutcome = 'unlocked' | 'pending' | 'failed';

export interface ModelUnlockIntentStorePorts {
  readonly refreshAccess: () => Promise<ModelUnlockAccessRead | null>;
  readonly announceCreditsChanged: () => void;
  readonly onBegin?: (intent: PendingModelUnlockIntent) => void;
  readonly onAccessConfirmed?: (intent: PendingModelUnlockIntent) => void;
  readonly reportError?: (error: unknown) => void;
  readonly now?: () => number;
}

export interface ModelUnlockIntentStore {
  readonly useStore: UseBoundStore<StoreApi<ModelUnlockIntentState>>;
  setConfirmedListener(
    listener: ((intent: PendingModelUnlockIntent) => void) | null,
  ): void;
  begin(
    intent: PendingModelUnlockIntent,
    handlers?: ModelUnlockIntentHandlers,
  ): void;
  clear(requestId?: string): void;
  reconcileAccount(accountKey: string | null): void;
  checkNow(): Promise<ModelUnlockCheckOutcome>;
  handleReturnLink(link: { readonly requestId: string }): void;
  retryApply(): Promise<boolean>;
  runPolling(requestId: string): () => void;
}

export function createModelUnlockIntentStore(
  ports: ModelUnlockIntentStorePorts,
): ModelUnlockIntentStore {
  const now = ports.now ?? Date.now;
  const useStore = create<ModelUnlockIntentState>(() => ({
    intent: null,
    phase: null,
  }));
  let handlers: ModelUnlockIntentHandlers = {};
  let confirmedListener: ((intent: PendingModelUnlockIntent) => void) | null =
    null;
  let checkInFlight: Promise<ModelUnlockCheckOutcome> | null = null;

  const isCurrent = (requestId: string): boolean =>
    useStore.getState().intent?.requestId === requestId;
  const report = (error: unknown): void => {
    ports.reportError?.(error);
  };

  function clear(requestId?: string): void {
    if (requestId !== undefined && !isCurrent(requestId)) return;
    handlers = {};
    useStore.setState({ intent: null, phase: null });
  }

  async function applyPendingModel(
    intent: PendingModelUnlockIntent,
  ): Promise<void> {
    const { apply, isStillWanted, resolveOwner } = handlers;
    useStore.setState({ phase: 'applying' });
    let applied: boolean | null = null;
    if (apply !== undefined) {
      let ownerStands = true;
      if (resolveOwner !== undefined) {
        try {
          ownerStands = (await resolveOwner()) === intent.owner;
        } catch (error) {
          report(error);
          ownerStands = false;
        }
      }
      if (
        ownerStands &&
        isCurrent(intent.requestId) &&
        (isStillWanted === undefined || isStillWanted())
      ) {
        try {
          applied = await apply();
        } catch (error) {
          report(error);
          applied = false;
        }
      }
    }
    if (!isCurrent(intent.requestId)) return;
    useStore.setState({
      phase: applied === false ? 'apply-failed' : 'unlocked',
    });
  }

  async function evaluate(
    read: ModelUnlockAccessRead | null,
  ): Promise<ModelUnlockCheckOutcome> {
    const { intent, phase } = useStore.getState();
    if (intent === null) return 'pending';
    if (phase !== 'waiting' && phase !== 'timed-out') return 'pending';
    if (read === null) return 'failed';
    if (read.accountKey !== intent.accountId) {
      clear(intent.requestId);
      return 'pending';
    }
    if (
      intent.owner !== (read.ownerKey ?? 'personal') ||
      !read.authoritative ||
      read.access !== 'unlocked'
    ) {
      return 'pending';
    }
    const applying = applyPendingModel(intent);
    ports.onAccessConfirmed?.(intent);
    try {
      ports.announceCreditsChanged();
    } catch (error) {
      report(error);
    }
    try {
      confirmedListener?.(intent);
    } finally {
      await applying;
    }
    return 'unlocked';
  }

  function checkNow(): Promise<ModelUnlockCheckOutcome> {
    if (checkInFlight !== null) return checkInFlight;
    const requestId = useStore.getState().intent?.requestId;
    const started = (handlers.refreshAccess ?? ports.refreshAccess)()
      .then(
        (read): Promise<ModelUnlockCheckOutcome> | ModelUnlockCheckOutcome =>
          requestId !== undefined && !isCurrent(requestId)
            ? 'pending'
            : evaluate(read),
      )
      .finally((): void => {
        if (checkInFlight === started) checkInFlight = null;
      });
    checkInFlight = started;
    return started;
  }

  async function retryApply(): Promise<boolean> {
    const { intent, phase } = useStore.getState();
    if (intent === null || phase !== 'apply-failed') return false;
    await applyPendingModel(intent);
    return (
      isCurrent(intent.requestId) && useStore.getState().phase === 'unlocked'
    );
  }

  function runPolling(requestId: string): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay = MODEL_UNLOCK_POLL_INTERVAL_MS;

    const schedule = (): void => {
      timer = setTimeout((): void => {
        timer = null;
        void tick();
      }, delay);
    };

    const tick = async (): Promise<void> => {
      if (stopped) return;
      const { intent, phase } = useStore.getState();
      if (intent?.requestId !== requestId || phase !== 'waiting') return;
      if (now() - intent.startedAt >= MODEL_UNLOCK_POLL_MAX_MS) {
        useStore.setState({ phase: 'timed-out' });
        return;
      }
      const outcome = await checkNow();
      if (stopped) return;
      delay =
        outcome === 'failed'
          ? Math.min(delay * 2, MODEL_UNLOCK_POLL_MAX_BACKOFF_MS)
          : MODEL_UNLOCK_POLL_INTERVAL_MS;
      const after = useStore.getState();
      if (after.intent?.requestId === requestId && after.phase === 'waiting') {
        schedule();
      }
    };

    schedule();
    return (): void => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
  }

  return {
    useStore,
    setConfirmedListener(listener): void {
      confirmedListener = listener;
    },
    begin(intent, intentHandlers = {}): void {
      handlers = intentHandlers;
      useStore.setState({ intent, phase: 'waiting' });
      ports.onBegin?.(intent);
    },
    clear,
    reconcileAccount(accountKey: string | null): void {
      const { intent } = useStore.getState();
      if (intent !== null && intent.accountId !== accountKey) clear();
    },
    checkNow,
    handleReturnLink(link: { readonly requestId: string }): void {
      const intent = useStore.getState().intent;
      if (
        isCurrent(link.requestId) &&
        intent &&
        now() - intent.startedAt < MODEL_UNLOCK_POLL_MAX_MS
      ) {
        void checkNow();
        return;
      }
      void ports.refreshAccess();
    },
    retryApply,
    runPolling,
  };
}
