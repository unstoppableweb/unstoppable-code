import { create } from 'zustand';
import {
  EMPTY_WORKFLOW_LIBRARY_FILTERS,
  EMPTY_WORKFLOW_RUN_FILTERS,
  WORKFLOW_NO_PROJECT,
  type WorkflowLibraryFilters,
  type WorkflowLibrarySort,
  type WorkflowRunFilters,
} from '@canopy/ui-app/workflows';
import type { WorkflowsPresetFilters } from '@/lib/navigation/workflows-target';

export interface WorkflowsSettledCounts {
  readonly runs?: number;
  readonly library?: number;
}

export interface WorkflowsViewState {
  readonly runsQuery: string;
  readonly runsFilters: WorkflowRunFilters;
  readonly runsScrollTop: number;
  readonly libraryFilters: WorkflowLibraryFilters;
  readonly librarySort: WorkflowLibrarySort;
  readonly libraryCollapsedGroups: ReadonlySet<string>;
  readonly scheduleProject: string | null;
  readonly contextKey: string | null;
  readonly settledCounts: Readonly<Record<string, WorkflowsSettledCounts>>;

  setRunsQuery: (query: string) => void;
  setRunsFilters: (filters: WorkflowRunFilters) => void;
  setRunsScrollTop: (scrollTop: number) => void;
  setLibraryFilters: (filters: WorkflowLibraryFilters) => void;
  setLibrarySort: (sort: WorkflowLibrarySort) => void;
  setLibraryCollapsedGroups: (groups: ReadonlySet<string>) => void;
  setScheduleProject: (project: string | null) => void;
  setSettledCount: (
    contextKey: string,
    tab: keyof WorkflowsSettledCounts,
    count: number,
  ) => void;
  applyPreset: (preset: WorkflowsPresetFilters) => void;
  clearLibraryFilters: () => void;
  resetForContext: (
    contextKey: string,
    projectIds: ReadonlySet<string>,
  ) => void;
}

function projectInContext(
  project: string | null,
  projectIds: ReadonlySet<string>,
): string | null {
  if (project === null || project === WORKFLOW_NO_PROJECT) return project;
  return projectIds.has(project) ? project : null;
}

export const useWorkflowsViewStore = create<WorkflowsViewState>((set) => ({
  runsQuery: '',
  runsFilters: EMPTY_WORKFLOW_RUN_FILTERS,
  runsScrollTop: 0,
  libraryFilters: EMPTY_WORKFLOW_LIBRARY_FILTERS,
  librarySort: 'recently-run',
  libraryCollapsedGroups: new Set<string>(),
  scheduleProject: null,
  contextKey: null,
  settledCounts: {},

  setRunsQuery: (runsQuery): void => set({ runsQuery }),
  setRunsFilters: (runsFilters): void => set({ runsFilters }),
  setRunsScrollTop: (runsScrollTop): void => set({ runsScrollTop }),
  setLibraryFilters: (libraryFilters): void => set({ libraryFilters }),
  setLibrarySort: (librarySort): void => set({ librarySort }),
  setLibraryCollapsedGroups: (libraryCollapsedGroups): void =>
    set({ libraryCollapsedGroups }),
  setScheduleProject: (scheduleProject): void => set({ scheduleProject }),
  setSettledCount: (contextKey, tab, count): void =>
    set((state) =>
      state.settledCounts[contextKey]?.[tab] === count
        ? state
        : {
            settledCounts: {
              ...state.settledCounts,
              [contextKey]: {
                ...state.settledCounts[contextKey],
                [tab]: count,
              },
            },
          },
    ),
  applyPreset: (preset): void =>
    set({
      ...(preset.libraryTriggers !== undefined
        ? {
            libraryFilters: {
              ...EMPTY_WORKFLOW_LIBRARY_FILTERS,
              triggers: preset.libraryTriggers,
            },
          }
        : {}),
      ...(preset.runKind !== undefined
        ? {
            runsQuery: '',
            runsFilters: {
              ...EMPTY_WORKFLOW_RUN_FILTERS,
              kind: preset.runKind,
            },
            runsScrollTop: 0,
          }
        : {}),
    }),
  clearLibraryFilters: (): void =>
    set({ libraryFilters: EMPTY_WORKFLOW_LIBRARY_FILTERS }),
  resetForContext: (contextKey, projectIds): void =>
    set((state) => {
      if (state.contextKey === contextKey) return state;
      if (state.contextKey === null) return { contextKey };
      const libraryProject = projectInContext(
        state.libraryFilters.project,
        projectIds,
      );
      return {
        contextKey,
        libraryCollapsedGroups: new Set<string>(),
        libraryFilters:
          libraryProject === state.libraryFilters.project
            ? state.libraryFilters
            : { ...state.libraryFilters, project: libraryProject },
        scheduleProject: projectInContext(state.scheduleProject, projectIds),
      };
    }),
}));
