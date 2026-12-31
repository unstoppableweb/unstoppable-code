import { useCallback, useState } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import type { SettingsRowFailure } from '@canopy/ui-shared/components';
import { inlineFailure } from '@/lib/inline-app-error';
import { useProjectIssueTracker } from '@/lib/projectIssueTracker';
import { isSameIssueTracker, useProjectsStore } from '@/stores/projectsStore';

export interface ProjectIssueTrackerDraft {
  readonly value: IssueTrackerConnection | null;
  readonly dirty: boolean;
  readonly failure: SettingsRowFailure | null;
  readonly setValue: (next: IssueTrackerConnection | null) => void;
  readonly reset: () => void;
  readonly save: () => Promise<boolean>;
}

interface DraftState {
  readonly projectId: string | null;
  readonly choice: { readonly value: IssueTrackerConnection | null } | null;
  readonly failure: SettingsRowFailure | null;
}

const EMPTY_STATE: DraftState = {
  projectId: null,
  choice: null,
  failure: null,
};

export function issueTrackerSaveFailure(
  appError: AppError | undefined,
  onRetry?: () => void,
): SettingsRowFailure {
  const details = appError ? inlineFailure(appError).details : undefined;
  return {
    message: 'Couldn’t save the issue tracker.',
    errorSource: 'project-issue-tracker-save',
    testId: 'project-issue-tracker-failure',
    ...(details === undefined ? {} : { details }),
    ...(onRetry === undefined ? {} : { onRetry }),
  };
}

export function useProjectIssueTrackerDraft(
  project: Pick<SidebarItem, 'id'> | null,
): ProjectIssueTrackerDraft {
  const projectId = project?.id ?? null;
  const saved = useProjectIssueTracker(projectId);
  const setWorkspaceIssueTracker = useProjectsStore(
    (s) => s.setWorkspaceIssueTracker,
  );
  const [state, setState] = useState<DraftState>(EMPTY_STATE);
  const current = state.projectId === projectId ? state : EMPTY_STATE;
  const value = current.choice ? current.choice.value : saved;
  const dirty = !isSameIssueTracker(value, saved);
  const setValue = useCallback(
    (next: IssueTrackerConnection | null): void =>
      setState({ projectId, choice: { value: next }, failure: null }),
    [projectId],
  );
  const reset = useCallback((): void => setState(EMPTY_STATE), []);
  const save = useCallback(async (): Promise<boolean> => {
    if (projectId === null || !dirty) return true;
    const changedSince = (state: DraftState): boolean =>
      state.projectId === projectId &&
      state.choice !== null &&
      !isSameIssueTracker(state.choice.value, value);
    try {
      await setWorkspaceIssueTracker(projectId, value);
      setState((previous) => (changedSince(previous) ? previous : EMPTY_STATE));
      return true;
    } catch (error) {
      const appError = toAppError(resolveClientAppError(error));
      setState((previous) => ({
        projectId,
        choice: changedSince(previous) ? previous.choice : { value },
        failure: issueTrackerSaveFailure(appError),
      }));
      return false;
    }
  }, [dirty, projectId, setWorkspaceIssueTracker, value]);
  return { value, dirty, failure: current.failure, setValue, reset, save };
}
