import { type JSX, useCallback, useMemo, useState } from 'react';
import {
  WORKSPACE_ROOT_REPO_ID,
  type CodeGraphPreferenceMode,
  type CodeGraphPreferences,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  FieldError,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsSelect,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { useProjectsStore } from '@/stores/projectsStore';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  WorkspaceMultiSelectPicker,
  type WorkspacePickerOption,
} from '@/components/worktree/WorkspaceMultiSelectPicker';
import { SettingsRow } from './SettingsLayout';
import {
  DEFAULT_CODE_GRAPH_PREFERENCES,
  normalizeCodeGraphPreferences,
} from './code-graph-preferences';
import { useStoredPreference } from './stored-preference-reads';

function selectCodeGraph(preferences: PreferencesData): CodeGraphPreferences {
  return normalizeCodeGraphPreferences(preferences.codeGraph);
}

const SAVE_ERROR_MESSAGE = 'Could not save Code Graph settings. Try again.';
const EMPTY_PICKER_MESSAGE = 'No code projects found.';

const MODE_OPTIONS: readonly SettingsSelectOption<CodeGraphPreferenceMode>[] = [
  {
    value: 'enabled',
    label: 'All projects',
    testId: 'code-graph-mode-enabled',
  },
  {
    value: 'selected-workspaces',
    label: 'Selected projects',
    testId: 'code-graph-mode-selected-workspaces',
  },
  { value: 'disabled', label: 'Off', testId: 'code-graph-mode-disabled' },
];

function isCodeGraphMode(value: string): value is CodeGraphPreferenceMode {
  return MODE_OPTIONS.some((option) => option.value === value);
}

export function FilesCodeGraphRows(): JSX.Element {
  const projects = useProjectsStore((state) => state.projects);
  const {
    value: codeGraph,
    current,
    loadFailure,
    save,
    saving,
  } = useStoredPreference(selectCodeGraph, 'settings-files-code-graph-load');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  const workspaceOptions = useMemo<WorkspacePickerOption[]>(() => {
    return projects
      .filter((project) => {
        if (project.type === 'single-repo') return true;
        if (project.type === 'cowork') return false;
        return (
          Boolean(project.sourceRepoPath) ||
          project.repos.some((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
        );
      })
      .map((project) => ({
        id: project.id,
        name: project.name,
        color: project.color,
        isMultiRepo: project.type === 'multi-repo',
        repoCount:
          project.type === 'multi-repo'
            ? Math.max(
                1,
                project.repos.filter(
                  (repo) => repo.id !== WORKSPACE_ROOT_REPO_ID,
                ).length,
              )
            : 1,
        temporary: project.type === 'multi-repo' && project.temporary === true,
        repoPath: project.type === 'single-repo' ? project.repoPath : undefined,
      }));
  }, [projects]);

  const persistCodeGraph = useCallback(
    async (next: CodeGraphPreferences): Promise<void> => {
      setSaveError(null);
      const result = await save(next, { codeGraph: next });
      if (!result.saved) setSaveError(SAVE_ERROR_MESSAGE);
    },
    [save],
  );

  const handleSelectMode = useCallback(
    (mode: string): void => {
      const held = current();
      if (held === null || !isCodeGraphMode(mode)) return;
      if (saving || mode === held.mode) return;
      void persistCodeGraph({ ...held, mode });
    },
    [current, persistCodeGraph, saving],
  );

  const handleToggleWorkspace = useCallback(
    (workspaceId: string): void => {
      const held = current();
      if (held === null || saving) return;
      const selectedWorkspaceIds = held.selectedWorkspaceIds.includes(
        workspaceId,
      )
        ? held.selectedWorkspaceIds.filter((id) => id !== workspaceId)
        : [...held.selectedWorkspaceIds, workspaceId];
      void persistCodeGraph({ ...held, selectedWorkspaceIds });
    },
    [current, persistCodeGraph, saving],
  );

  const reported = codeGraph ?? DEFAULT_CODE_GRAPH_PREFERENCES;
  useCurrentUiStateReporter('settings.codeGraph', {
    loaded: codeGraph !== null,
    mode: reported.mode,
    selectedWorkspaceIds: reported.selectedWorkspaceIds,
    generationTimeoutMinutes: reported.generationTimeoutMinutes,
    saving,
    saveErrorVisible: saveError !== null,
    timeoutErrorVisible: false,
  });

  return (
    <>
      <SettingsRow
        label="Code Graph"
        htmlFor="settings-files-code-graph"
        description={
          loadFailure === null ? (
            'Index code so agents can navigate it and judge impact.'
          ) : (
            <SettingsRowFailureText failure={loadFailure} />
          )
        }
        dataTestId="settings-files-code-graph-row"
        control={
          <>
            {loadFailure === null ? null : (
              <SettingsRowFailureActions failure={loadFailure} />
            )}
            <SettingsSelect
              id="settings-files-code-graph"
              options={MODE_OPTIONS}
              value={codeGraph === null ? null : codeGraph.mode}
              placeholder=""
              disabled={codeGraph === null || saving}
              onValueChange={handleSelectMode}
              data-testid="settings-files-code-graph"
            />
          </>
        }
      >
        {saveError !== null && (
          <FieldError id="settings-files-code-graph-error" announce>
            {saveError}
          </FieldError>
        )}
      </SettingsRow>
      {codeGraph?.mode === 'selected-workspaces' && (
        <SettingsRow
          label="Projects"
          description="Code Graph runs only in the projects you pick."
          dataTestId="settings-files-code-graph-projects"
        >
          {workspaceOptions.length > 0 ? (
            <WorkspaceMultiSelectPicker
              options={workspaceOptions}
              selectedWorkspaceIds={codeGraph.selectedWorkspaceIds}
              onToggleWorkspace={handleToggleWorkspace}
              searchQuery={searchQuery}
              onSearchQueryChange={setSearchQuery}
              label="Projects"
              testIdPrefix="code-graph-workspace-picker"
              listHeight="medium"
            />
          ) : (
            <p
              className="text-s fg-secondary"
              data-testid="code-graph-workspace-picker-empty"
            >
              {EMPTY_PICKER_MESSAGE}
            </p>
          )}
        </SettingsRow>
      )}
    </>
  );
}
