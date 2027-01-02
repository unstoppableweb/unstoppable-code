import { create } from 'zustand';
import type { SpaceNotificationClass } from '@canopy/protocol/space-notifications';
import {
  EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT,
  evaluateScopedSpaceNotification,
  spaceNotificationScopeKey,
} from '@canopy/desktop-shared/lib/space-notification-policy';
import type {
  SpaceNotificationPolicySnapshot,
  SpaceNotificationScope,
  SpaceNotificationSetStatus,
} from '@canopy/desktop-shared/types';
import {
  SPACE_NOTIFICATION_MENU_COPY,
  type SpaceNotificationMenuChoice,
  type SpaceNotificationMenuState,
} from '@canopy/ui-shared/components';

interface SpaceMenuProgress {
  readonly status: 'loading' | 'saving' | 'failed';
  readonly pendingChoice?: SpaceNotificationMenuChoice;
  readonly failure?: string;
}

export interface SpaceNotificationStore {
  snapshot: SpaceNotificationPolicySnapshot;
  progress: Record<string, SpaceMenuProgress>;
  applySnapshot: (snapshot: SpaceNotificationPolicySnapshot) => void;
  refresh: (scope: SpaceNotificationScope) => Promise<void>;
  setChoice: (
    scope: SpaceNotificationScope,
    choice: SpaceNotificationMenuChoice,
  ) => Promise<void>;
}

function failureCopy(
  status: Exclude<SpaceNotificationSetStatus, 'saved'>,
): string {
  switch (status) {
    case 'conflict':
      return SPACE_NOTIFICATION_MENU_COPY.changedElsewhere;
    case 'unavailable':
      return SPACE_NOTIFICATION_MENU_COPY.loadFailed;
    case 'disabled':
      return SPACE_NOTIFICATION_MENU_COPY.writesClosed;
    case 'busy':
      return SPACE_NOTIFICATION_MENU_COPY.deliveryInProgress;
    case 'failed':
      return SPACE_NOTIFICATION_MENU_COPY.saveFailed;
  }
}

function getApi(): typeof window.api.spaceNotifications | undefined {
  return typeof window !== 'undefined'
    ? window.api?.spaceNotifications
    : undefined;
}

function withoutKey(
  progress: Record<string, SpaceMenuProgress>,
  key: string,
): Record<string, SpaceMenuProgress> {
  if (!(key in progress)) return progress;
  const next = { ...progress };
  delete next[key];
  return next;
}

export const useSpaceNotificationStore = create<SpaceNotificationStore>(
  (set, get) => ({
    snapshot: EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT,
    progress: {},
    applySnapshot: (snapshot): void => {
      const accountChanged = snapshot.accountKey !== get().snapshot.accountKey;
      set((state) => ({
        snapshot,
        progress: accountChanged ? {} : state.progress,
      }));
    },
    refresh: async (scope): Promise<void> => {
      const api = getApi();
      const key = spaceNotificationScopeKey(scope);
      const accountKey = get().snapshot.accountKey;
      if (!api || !accountKey) return;
      const current = get().progress[key];
      if (current?.status === 'saving' || current?.status === 'loading') return;
      const unknown = !get().snapshot.spaces[key];
      const quiet =
        unknown &&
        (current?.status === 'failed' || get().snapshot.syncedAt === null);
      if (unknown && !quiet) {
        set((state) => ({
          progress: { ...state.progress, [key]: { status: 'loading' } },
        }));
      }
      try {
        get().applySnapshot(await api.refresh(scope));
      } catch {
      } finally {
        if (get().snapshot.accountKey === accountKey) {
          set((state) => {
            const settled = state.progress[key];
            const reading =
              settled?.status === 'loading' ||
              (quiet && (settled === undefined || settled.status === 'failed'));
            if (!reading) return state;
            if (state.snapshot.spaces[key]) {
              return settled === undefined
                ? state
                : { progress: withoutKey(state.progress, key) };
            }
            return {
              progress: {
                ...state.progress,
                [key]: {
                  status: 'failed',
                  failure: SPACE_NOTIFICATION_MENU_COPY.loadFailed,
                },
              },
            };
          });
        }
      }
    },
    setChoice: async (scope, requested): Promise<void> => {
      const choice = requested === 'all' ? null : requested;
      const api = getApi();
      const key = spaceNotificationScopeKey(scope);
      const { snapshot, progress } = get();
      const space = snapshot.spaces[key];
      if (!api || !snapshot.accountKey || !space) return;
      if (
        progress[key]?.status === 'saving' ||
        progress[key]?.status === 'loading'
      )
        return;
      if (!snapshot.writesEnabled || space.override === choice) return;
      const accountKey = snapshot.accountKey;
      set((state) => ({
        progress: {
          ...state.progress,
          [key]: { status: 'saving', pendingChoice: choice },
        },
      }));
      let status: SpaceNotificationSetStatus = 'failed';
      try {
        const result = await api.set({
          ...scope,
          override: choice,
          expectedRevision: space.revision,
        });
        status = result.status;
        get().applySnapshot(result.snapshot);
      } catch {
        status = 'failed';
      }
      if (get().snapshot.accountKey !== accountKey) return;
      set((state) => ({
        progress:
          status === 'saved'
            ? withoutKey(state.progress, key)
            : {
                ...state.progress,
                [key]: { status: 'failed', failure: failureCopy(status) },
              },
      }));
    },
  }),
);

export function spaceNotificationMenuStateFor(
  state: Pick<SpaceNotificationStore, 'snapshot' | 'progress'>,
  scope: SpaceNotificationScope,
): SpaceNotificationMenuState {
  const key = spaceNotificationScopeKey(scope);
  const progress = state.progress[key];
  const space = state.snapshot.spaces[key];
  if (!state.snapshot.accountKey) {
    return {
      status: 'ready',
      selectionKnown: false,
      override: null,
      disabledReason: SPACE_NOTIFICATION_MENU_COPY.signIn,
    };
  }
  if (!space) {
    if (state.snapshot.syncedAt === null && progress?.status !== 'loading') {
      return {
        status: 'failed',
        selectionKnown: false,
        override: null,
        failure: progress?.failure ?? SPACE_NOTIFICATION_MENU_COPY.loadFailed,
        disabledReason: SPACE_NOTIFICATION_MENU_COPY.loadFailed,
      };
    }
    return {
      status:
        progress?.status === 'failed'
          ? 'failed'
          : progress?.status === 'loading'
            ? 'loading'
            : 'ready',
      selectionKnown: false,
      override: null,
      failure: progress?.failure,
      disabledReason:
        progress?.status === 'loading'
          ? undefined
          : SPACE_NOTIFICATION_MENU_COPY.loadFailed,
    };
  }
  return {
    status: progress?.status ?? 'ready',
    override: space.override,
    pendingChoice: progress?.pendingChoice,
    failure: progress?.failure,
    disabledReason: state.snapshot.writesEnabled
      ? undefined
      : SPACE_NOTIFICATION_MENU_COPY.writesClosed,
  };
}

export interface ScopedNotificationDescriptor extends SpaceNotificationScope {
  eventClass: SpaceNotificationClass;
  occurredAt?: number;
}

export function isSpaceNotificationDeliverable(
  scope: SpaceNotificationScope,
  eventClass: SpaceNotificationClass,
  occurredAtMs: number = Date.now(),
): boolean {
  return (
    evaluateScopedSpaceNotification(
      useSpaceNotificationStore.getState().snapshot,
      scope,
      eventClass,
      occurredAtMs,
    ) === 'eligible'
  );
}

let bridgeStarted = false;

export function startSpaceNotificationBridge(): void {
  const api = getApi();
  if (bridgeStarted || !api?.onChanged) return;
  bridgeStarted = true;
  let broadcastSeen = false;
  api.onChanged((snapshot) => {
    broadcastSeen = true;
    useSpaceNotificationStore.getState().applySnapshot(snapshot);
  });
  void api
    .getSnapshot()
    .then((snapshot) => {
      if (!broadcastSeen)
        useSpaceNotificationStore.getState().applySnapshot(snapshot);
    })
    .catch(() => {});
}

startSpaceNotificationBridge();

export function isScopedNotificationDeliverable(
  descriptor: ScopedNotificationDescriptor,
): boolean {
  return isSpaceNotificationDeliverable(
    descriptor,
    descriptor.eventClass,
    descriptor.occurredAt,
  );
}
