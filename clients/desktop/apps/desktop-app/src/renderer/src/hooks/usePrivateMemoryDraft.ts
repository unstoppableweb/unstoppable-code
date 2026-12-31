import { useCallback, useState } from 'react';
import { saveWorkspacePrivateMemory } from '@/lib/privateMemory';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export interface PrivateMemoryProjection {
  readonly id: string;
  readonly privateMemory?: boolean;
  readonly privateMemoryManagedBy?: 'organization';
}

export interface PrivateMemoryDraft {
  readonly checked: boolean;
  readonly managed: boolean;
  readonly organizationName: string | undefined;
  readonly dirty: boolean;
  readonly error: string | null;
  readonly setChecked: (next: boolean) => void;
  readonly reset: () => void;
  readonly save: () => Promise<boolean>;
}

interface DraftState {
  readonly workspaceId: string | null;
  readonly draft: boolean | null;
  readonly error: string | null;
}

const EMPTY_STATE: DraftState = { workspaceId: null, draft: null, error: null };

export function usePrivateMemoryDraft(
  project: PrivateMemoryProjection | null,
): PrivateMemoryDraft {
  const [state, setState] = useState<DraftState>(EMPTY_STATE);
  const workspaceId = project?.id ?? null;
  const current = state.workspaceId === workspaceId ? state : EMPTY_STATE;
  const projected = project?.privateMemory === true;
  const managed = project?.privateMemoryManagedBy === 'organization';
  const checked = managed ? projected : (current.draft ?? projected);
  const dirty = !managed && checked !== projected;

  const organizationId = useProjectsStore((store): string | undefined => {
    if (workspaceId === null) return undefined;
    return store.projects.find((item) => item.id === workspaceId)?.owner
      ?.organizationId;
  });
  const organizationName = useWorkspaceContextStore(
    (store): string | undefined =>
      organizationId === undefined
        ? undefined
        : store.state.organizations.find(
            (organization) => organization.id === organizationId,
          )?.name,
  );

  const setChecked = useCallback(
    (next: boolean): void =>
      setState({ workspaceId, draft: next, error: null }),
    [workspaceId],
  );
  const reset = useCallback((): void => setState(EMPTY_STATE), []);
  const save = useCallback(async (): Promise<boolean> => {
    if (workspaceId === null || !dirty) return true;
    const changedSince = (state: DraftState): boolean =>
      state.workspaceId === workspaceId &&
      state.draft !== null &&
      state.draft !== checked;
    try {
      await saveWorkspacePrivateMemory(workspaceId, checked);
      setState((previous) => (changedSince(previous) ? previous : EMPTY_STATE));
      return true;
    } catch (cause) {
      const error =
        cause instanceof Error ? cause.message : "Couldn't save Private memory";
      setState((previous) => ({
        workspaceId,
        draft: changedSince(previous) ? previous.draft : null,
        error,
      }));
      return false;
    }
  }, [checked, dirty, workspaceId]);

  return {
    checked,
    managed,
    organizationName,
    dirty,
    error: current.error,
    setChecked,
    reset,
    save,
  };
}
