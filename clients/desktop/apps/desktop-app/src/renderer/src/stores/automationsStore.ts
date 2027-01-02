import { readCoworkFolderMissing } from '@canopy/protocol/canopy-core';
import { isOneTimeChatPrompt } from '@canopy/desktop-shared/types';
import { localSendOwner } from './chat/local-send-owner';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from './workspaceContextStore';

import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  ApproveAutomationSharedPipelineReviewRequest,
  ApproveAutomationSharedPipelineReviewResponse,
  AutomationCancelRunRequest,
  AutomationCreateRequest,
  AutomationDeleteRequest,
  AutomationMutationResponse,
  AutomationRunNowRequest,
  AutomationScheduleMoveRequest,
  AutomationScheduleMoveResponse,
  AutomationUpdateRequest,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';

export interface AutomationsStore {
  activities: ScheduledActivity[];
  recentRuns: ScheduledActivityRun[];
  loading: boolean;
  hydrated: boolean;
  appliedSnapshotRevision: number;
  error: string | null;
  mutationError: string | null;
  subscribeBridge: () => () => void;
  hydrate: (options?: { joinInFlight?: boolean }) => Promise<void>;
  createActivity: (
    request: AutomationCreateRequest,
  ) => Promise<AutomationMutationResponse>;
  updateActivity: (
    request: AutomationUpdateRequest,
  ) => Promise<AutomationMutationResponse>;
  moveSchedule: (
    request: AutomationScheduleMoveRequest,
  ) => Promise<AutomationScheduleMoveResponse>;
  deleteActivity: (
    id: string,
    options?: Omit<AutomationDeleteRequest, 'id'>,
  ) => Promise<AutomationMutationResponse>;
  runNow: (id: string) => Promise<AutomationMutationResponse>;
  cancelRun: (runId: string) => Promise<AutomationMutationResponse>;
  approveSharedPipelineReview: (
    request: ApproveAutomationSharedPipelineReviewRequest,
  ) => Promise<ApproveAutomationSharedPipelineReviewResponse>;
  clearMutationError: () => void;
}

function getApi(): typeof window.api.automations | undefined {
  return typeof window !== 'undefined' ? window.api?.automations : undefined;
}

function resourceContextGeneration(): number | undefined {
  return organizationProjectsAvailable()
    ? useWorkspaceContextStore.getState().appliedGeneration
    : undefined;
}

const pendingHydrations = new Map<number | undefined, Promise<void>>();
let snapshotRevision = 0;

export function automationSnapshotRequestRevision(): number {
  return snapshotRevision;
}

export const useAutomationsStore = create<AutomationsStore>((set, get) => ({
  activities: [],
  recentRuns: [],
  loading: false,
  hydrated: false,
  appliedSnapshotRevision: 0,
  error: null,
  mutationError: null,
  subscribeBridge: (): (() => void) => {
    const api = getApi();
    if (!api?.onChanged) {
      return (): void => undefined;
    }
    const unsubscribeContext = useWorkspaceContextStore.subscribe(
      (state, previous) => {
        if (
          resourceContextGeneration() === undefined ||
          state.appliedGeneration === previous.appliedGeneration
        )
          return;
        set({
          activities: [],
          recentRuns: [],
          hydrated: false,
        });
        void get().hydrate();
      },
    );
    const unsubscribeBridge = api.onChanged((snapshot) => {
      if (resourceContextGeneration() !== undefined) {
        void get().hydrate();
        return;
      }
      snapshotRevision += 1;
      set({
        activities: snapshot.activities,
        recentRuns: snapshot.recentRuns,
        appliedSnapshotRevision: snapshotRevision,
        hydrated: true,
        loading: false,
        error: null,
      });
    });
    return (): void => {
      unsubscribeBridge();
      unsubscribeContext();
    };
  },
  hydrate: async (options): Promise<void> => {
    const api = getApi();
    if (!api?.list) {
      set({ hydrated: true, loading: false, error: null });
      return;
    }
    const generation = resourceContextGeneration();
    const pending = pendingHydrations.get(generation);
    const request =
      options?.joinInFlight && pending
        ? pending
        : (async (): Promise<void> => {
            const revision = ++snapshotRevision;
            set({ loading: true, error: null });
            try {
              const snapshot = await api.list();
              if (
                generation !== resourceContextGeneration() ||
                revision !== snapshotRevision
              )
                return;
              set({
                activities: snapshot.activities,
                recentRuns: snapshot.recentRuns,
                appliedSnapshotRevision: revision,
                loading: false,
                hydrated: true,
                error: null,
              });
            } catch (error: unknown) {
              if (
                generation !== resourceContextGeneration() ||
                revision !== snapshotRevision
              )
                return;
              const message =
                error instanceof Error
                  ? error.message
                  : 'Failed to load workflows.';
              set({ loading: false, error: message });
            }
          })();
    pendingHydrations.set(generation, request);
    try {
      await request;
      if (options?.joinInFlight) {
        let completed = request;
        let replacement = pendingHydrations.get(generation);
        while (
          generation === resourceContextGeneration() &&
          replacement &&
          replacement !== completed
        ) {
          await replacement;
          completed = replacement;
          replacement = pendingHydrations.get(generation);
        }
      }
    } finally {
      if (pendingHydrations.get(generation) === request) {
        pendingHydrations.delete(generation);
      }
    }
  },
  createActivity: async (request): Promise<AutomationMutationResponse> => {
    if (request.composerOwner === undefined && isOneTimeChatPrompt(request)) {
      const owner = localSendOwner('');
      if (owner !== undefined) {
        const composerOwner = await resolveSendIdentity(owner);
        if (
          composerOwner === null ||
          owner !== useWorkspaceContextStore.getState().accountEpoch
        )
          return { ok: false, error: 'Could not schedule message.' };
        request = { ...request, composerOwner };
      }
    }
    return await runMutation(set, (api) => api.create(request));
  },
  updateActivity: async (request): Promise<AutomationMutationResponse> => {
    return await runMutation(set, (api) => api.update(request));
  },
  deleteActivity: async (id, options): Promise<AutomationMutationResponse> => {
    const payload: AutomationDeleteRequest = {
      id,
      ...(options?.keepPipeline ? { keepPipeline: true } : {}),
      ...(options?.workflow ? { workflow: true } : {}),
      ...(options?.pendingUsageLimitResumeOnly
        ? { pendingUsageLimitResumeOnly: true }
        : {}),
    };
    return await runMutation(set, (api) => api.delete(payload));
  },
  moveSchedule: async (request): Promise<AutomationScheduleMoveResponse> => {
    const api = getApi();
    if (!api) return { ok: false, error: 'Automations IPC unavailable.' };
    try {
      return await api.moveSchedule(request);
    } catch (error: unknown) {
      reportClientAppError(error);
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
  runNow: async (id): Promise<AutomationMutationResponse> => {
    const payload: AutomationRunNowRequest = { id };
    return await runMutation(set, (api) => api.runNow(payload));
  },
  cancelRun: async (runId): Promise<AutomationMutationResponse> => {
    const payload: AutomationCancelRunRequest = { runId };
    return await runMutation(set, (api) => api.cancelRun(payload));
  },
  approveSharedPipelineReview: async (
    request,
  ): Promise<ApproveAutomationSharedPipelineReviewResponse> => {
    const api = getApi();
    if (!api) return { ok: false, error: 'Automations IPC unavailable.' };
    set({ mutationError: null });
    try {
      return await api.approveSharedPipelineReview(request);
    } catch (error: unknown) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : 'Failed to approve the workflow.',
      };
    }
  },
  clearMutationError: (): void => {
    set({ mutationError: null });
  },
}));

type SetState = (
  partial:
    | Partial<AutomationsStore>
    | ((state: AutomationsStore) => Partial<AutomationsStore>),
) => void;

async function runMutation(
  set: SetState,
  call: (
    api: NonNullable<ReturnType<typeof getApi>>,
  ) => Promise<AutomationMutationResponse>,
): Promise<AutomationMutationResponse> {
  const api = getApi();
  if (!api) {
    const result: AutomationMutationResponse = {
      ok: false,
      error: 'Automations IPC unavailable.',
    };
    set({ mutationError: result.error });
    return result;
  }
  set({ mutationError: null });
  try {
    const result = await call(api);
    if (!result.ok) {
      set({ mutationError: result.error });
    }
    return result;
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Failed to update workflows.';
    const coworkFolderMissing = readCoworkFolderMissing(error);
    const result: AutomationMutationResponse = {
      ok: false,
      error: message,
      ...(coworkFolderMissing ? { coworkFolderMissing } : {}),
    };
    set({ mutationError: message });
    return result;
  }
}
