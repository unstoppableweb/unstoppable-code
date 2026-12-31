import { useEffect } from 'react';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { OrganizationLayerView } from '@canopy/desktop-shared/lib/organization-capabilities';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { useProjectsStore } from './projectsStore';
import { connectorScopeWorkspaceId } from './chat/tab-utils';

interface OrganizationLayerState {
  views: Record<string, OrganizationLayerView | null>;
  load: (projectId: string, worktreeId: string) => Promise<void>;
  reload: (projectId: string, worktreeId: string) => Promise<void>;
}

const targetKey = (projectId: string, worktreeId: string): string =>
  `${projectId}/${worktreeId}`;

const inFlight = new Map<string, Promise<void>>();
const generations = new Map<string, number>();
let changeSubscribed = false;

function invalidate(key: string): void {
  generations.set(key, (generations.get(key) ?? 0) + 1);
}

export const useOrganizationLayerStore = create<OrganizationLayerState>(
  (set, get) => ({
    views: {},
    load: (projectId, worktreeId): Promise<void> => {
      const api = window.api?.organizationCapabilities;
      if (!api) return Promise.resolve();
      if (!changeSubscribed) {
        changeSubscribed = true;
        window.addEventListener?.(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, () => {
          const keys = new Set([
            ...Object.keys(get().views),
            ...inFlight.keys(),
          ]);
          set({ views: {} });
          for (const key of keys) {
            invalidate(key);
            const slash = key.indexOf('/');
            void get().load(key.slice(0, slash), key.slice(slash + 1));
          }
        });
        api.onLayerChanged(() => {
          const keys = new Set([
            ...Object.keys(get().views),
            ...inFlight.keys(),
          ]);
          for (const key of keys) {
            invalidate(key);
            const slash = key.indexOf('/');
            void get().load(key.slice(0, slash), key.slice(slash + 1));
          }
        });
      }
      const key = targetKey(projectId, worktreeId);
      if (
        isWebCoreScope(projectId) ||
        isWebCoreScope(worktreeId) ||
        isPairedComputerId(projectId) ||
        isPairedComputerId(worktreeId)
      ) {
        if (get().views[key] !== null)
          set((state) => ({ views: { ...state.views, [key]: null } }));
        return Promise.resolve();
      }
      const running = inFlight.get(key);
      if (running) return running;
      const read = (async (): Promise<void> => {
        for (;;) {
          const started = generations.get(key) ?? 0;
          let view: OrganizationLayerView | null;
          try {
            view = await api.getLayer(projectId, worktreeId);
          } catch (error: unknown) {
            reportClientAppError(error);
            return;
          }
          if ((generations.get(key) ?? 0) !== started) continue;
          set((state) => ({ views: { ...state.views, [key]: view } }));
          return;
        }
      })().finally(() => inFlight.delete(key));
      inFlight.set(key, read);
      return read;
    },
    reload: (projectId, worktreeId): Promise<void> => {
      invalidate(targetKey(projectId, worktreeId));
      return get().load(projectId, worktreeId);
    },
  }),
);

export function useOrganizationLayer(
  projectId: string | null | undefined,
  worktreeId: string | null | undefined,
): OrganizationLayerView | null | undefined {
  const key =
    projectId && worktreeId ? targetKey(projectId, worktreeId) : undefined;
  const view = useOrganizationLayerStore((state) =>
    key === undefined ? undefined : state.views[key],
  );
  const ownerWorkspaceId =
    projectId && worktreeId
      ? connectorScopeWorkspaceId(projectId, worktreeId)
      : undefined;
  const ownerKey = useProjectsStore((state) => {
    if (ownerWorkspaceId === undefined) return '';
    const owner = state.projects.find(
      (project) => project.id === ownerWorkspaceId,
    )?.owner;
    return owner ? JSON.stringify(owner) : '';
  });
  const reload = useOrganizationLayerStore((state) => state.reload);
  useEffect(() => {
    if (projectId && worktreeId) void reload(projectId, worktreeId);
  }, [reload, projectId, worktreeId, ownerKey]);
  return view;
}
