import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanopyApi,
  FileIndexingCustomGlob,
  FileIndexingPreferences,
  FileLabelBucket,
} from '@canopy/desktop-shared/types';
import {
  Button,
  FormField,
  DialogModal,
  ErrorState,
  FieldError,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsMultiSelect,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { useCodeGraphExperimentEnabled } from '@/hooks/useCodeGraphExperimentEnabled';
import { useFileTabUiStore } from '@/stores/fileTabUiStore';
import { useFileListStore } from '@/stores/fileListStore';
import { useFileLabelsStore } from '@/stores/fileLabelsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  getBuiltinRows,
  getCustomRows,
  loadFilesTabState,
  validateNewCustomGlob,
  type FilesTabBuiltinRow,
  type FilesTabState,
} from './filesTabState';
import { FileLabelsSection } from './FileLabelsSection';
import { FilesCodeGraphRows } from './FilesCodeGraphRows';
import { OpenInAppsSection } from './OpenInAppsSection';
import { PlanFilesSection } from './PlanFilesSection';
import {
  SettingsGroup,
  SettingsPage,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';
import { holdsStoredPreferences } from './stored-preference-reads';

/**
 * Generate a stable id for a new custom glob without depending on the
 * presence of `crypto.randomUUID()` in older Electron renderer contexts.
 */
function makeCustomGlobId(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `glob-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

const SAVE_ERROR_MESSAGE = 'Unable to save Do not index settings.';

// Thrown and caught here, never shown: it sends a save whose reply held
// stand-ins down the failed-save path.
const UNCONFIRMED_SAVE = 'The save was not confirmed.';

/** Where the Changed files filter's "Edit labels" lands on this tab. */
const LABELS_SECTION_TEST_ID = 'settings-files-labels-section';

/**
 * Settings › Files (redesign 2026-11-23): auto save and Code Graph, what
 * search leaves out, file labels, plan files, and the apps in the "Open in"
 * menu. It absorbs the former Applications and Plan detection pages and Code
 * Graph's availability; every change saves at once.
 */
export function FilesTab(): JSX.Element {
  const codeGraphEnabled = useCodeGraphExperimentEnabled();
  const labelsSectionExpandRequest = useFileLabelsStore(
    (s) => s.labelsSectionExpandRequest,
  );
  const consumeLabelsSectionExpandRequest = useFileLabelsStore(
    (s) => s.consumeLabelsSectionExpandRequest,
  );
  const [loadVersion, setLoadVersion] = useState<number>(0);
  const [state, setState] = useState<FilesTabState>({ status: 'loading' });
  const latestSaveRequestIdRef = useRef<number>(0);
  const latestCommittedSaveIdRef = useRef<number>(0);
  const lastSavedFileIndexingRef = useRef<FileIndexingPreferences | undefined>(
    undefined,
  );

  // The labels list is always on the tab now: a request to open it (the
  // Changed files filter's Settings entry) brings it into view.
  useEffect(() => {
    if (consumeLabelsSectionExpandRequest()) {
      useNavigationStore
        .getState()
        .showSettingsScrollTarget(LABELS_SECTION_TEST_ID);
    }
  }, [consumeLabelsSectionExpandRequest, labelsSectionExpandRequest]);

  useEffect((): (() => void) => {
    let cancelled = false;
    const api: CanopyApi = window.api;
    // Read again (the page coming back into view), the page keeps what it
    // shows until the new values land.
    setState((current) =>
      current.status === 'ready' ? current : { status: 'loading' },
    );
    void loadFilesTabState(api).then((nextState) => {
      if (!cancelled) {
        if (nextState.status === 'ready') {
          lastSavedFileIndexingRef.current = nextState.fileIndexing;
          latestCommittedSaveIdRef.current = latestSaveRequestIdRef.current;
        }
        // A read that fails once the page has its values keeps them: the
        // globs and labels are written whole, from what the host stored.
        setState((current) =>
          nextState.status === 'error' && current.status === 'ready'
            ? current
            : nextState,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadVersion]);

  const handleAutoSaveToggle = useCallback((next: boolean): void => {
    setState((prev) => {
      if (prev.status !== 'ready') return prev;
      return { ...prev, autoSaveEnabled: next };
    });
    // Reflect immediately in the runtime preference so the desktop session
    // controller reacts (scheduling/cancelling autosave) before the persisted
    // preference round-trips.
    useFileTabUiStore.getState().setAutoSaveEnabled(next);
    const api: CanopyApi = window.api;
    void api.savePreferences({ fileAutoSave: next }).catch(() => {
      // Persistence may fail if userData is unavailable. The runtime store
      // already reflects the user's choice for this session.
    });
  }, []);

  /**
   * Apply a `fileIndexing` change locally + persist. On success, invalidate
   * every cached file index/tree so the new exclusions take effect on the
   * next fetch. On failure, surface a `saveStatus: 'error'` and keep the
   * UI rolled back to whatever the previous saved state was.
   */
  const persistFileIndexing = useCallback(
    async (next: FileIndexingPreferences): Promise<void> => {
      const requestId = latestSaveRequestIdRef.current + 1;
      latestSaveRequestIdRef.current = requestId;
      // Optimistic update so the UI reflects the toggle immediately.
      setState((prev) => {
        if (prev.status !== 'ready') return prev;
        return {
          ...prev,
          fileIndexing: next,
          builtinRows: getBuiltinRows(next),
          customRows: getCustomRows(next),
          saveStatus: 'saving',
        };
      });

      try {
        const reply = await window.api.savePreferences({ fileIndexing: next });
        // A reply that holds stand-ins confirms nothing was stored.
        if (!holdsStoredPreferences(reply)) throw new Error(UNCONFIRMED_SAVE);
        if (requestId > latestCommittedSaveIdRef.current) {
          latestCommittedSaveIdRef.current = requestId;
          lastSavedFileIndexingRef.current = next;
        }
        if (requestId !== latestSaveRequestIdRef.current) {
          return;
        }
        setState((prev) => {
          if (prev.status !== 'ready') return prev;
          return { ...prev, saveStatus: 'idle' };
        });
        // Drop every cached file index/tree so the new exclusions are
        // applied the next time anything is fetched.
        useFileListStore.getState().invalidateAll();
      } catch {
        if (requestId !== latestSaveRequestIdRef.current) {
          return;
        }
        setState((prev) => {
          if (prev.status !== 'ready') return prev;
          const rolledBack =
            lastSavedFileIndexingRef.current ?? prev.fileIndexing;
          return {
            ...prev,
            fileIndexing: rolledBack,
            builtinRows: getBuiltinRows(rolledBack),
            customRows: getCustomRows(rolledBack),
            saveStatus: 'error',
          };
        });
      }
    },
    [],
  );

  const handleBuiltinsChange = useCallback(
    (enabledIds: readonly string[]): void => {
      if (state.status !== 'ready') return;
      const enabled = new Set(enabledIds);
      void persistFileIndexing({
        ...state.fileIndexing,
        disabledBuiltinGlobIds: state.builtinRows
          .map((row) => row.id)
          .filter((id) => !enabled.has(id)),
      });
    },
    [persistFileIndexing, state],
  );

  const handleAddCustomGlob = useCallback(
    (pattern: string): string | null => {
      if (state.status !== 'ready') return null;
      const existingPatterns = state.fileIndexing.customGlobs.map(
        (g) => g.pattern,
      );
      const validation = validateNewCustomGlob(pattern, existingPatterns);
      if (validation) return validation;

      const newGlob: FileIndexingCustomGlob = {
        id: makeCustomGlobId(),
        pattern: pattern.trim(),
        enabled: true,
      };
      void persistFileIndexing({
        ...state.fileIndexing,
        customGlobs: [...state.fileIndexing.customGlobs, newGlob],
      });
      return null;
    },
    [persistFileIndexing, state],
  );

  const handleRemoveCustomGlob = useCallback(
    (id: string): void => {
      if (state.status !== 'ready') return;
      void persistFileIndexing({
        ...state.fileIndexing,
        customGlobs: state.fileIndexing.customGlobs.filter((g) => g.id !== id),
      });
    },
    [persistFileIndexing, state],
  );

  /**
   * Persist a Labels change. The editor owns its local mirror (matching the
   * BranchDisplayMappings model), so failures surface an inline error banner
   * rather than rolling the editor back. The runtime store updates
   * immediately so the changed-file surfaces re-classify without a reload.
   */
  const persistFileLabels = useCallback(
    async (labels: FileLabelBucket[]): Promise<void> => {
      setState((prev) => {
        if (prev.status !== 'ready') return prev;
        return { ...prev, fileLabels: labels, labelsSaveStatus: 'saving' };
      });
      useFileLabelsStore.getState().setLabels(labels);
      try {
        const reply = await window.api.savePreferences({ fileLabels: labels });
        if (!holdsStoredPreferences(reply)) throw new Error(UNCONFIRMED_SAVE);
        setState((prev) => {
          if (prev.status !== 'ready') return prev;
          return { ...prev, labelsSaveStatus: 'idle' };
        });
      } catch {
        setState((prev) => {
          if (prev.status !== 'ready') return prev;
          return { ...prev, labelsSaveStatus: 'error' };
        });
      }
    },
    [],
  );

  const handleSaveFileLabels = useCallback(
    (labels: FileLabelBucket[]): void => {
      void persistFileLabels(labels);
    },
    [persistFileLabels],
  );

  if (state.status === 'loading') {
    return (
      <SettingsPage title="Files">
        <SettingsLoading />
      </SettingsPage>
    );
  }

  if (state.status === 'error') {
    return (
      <SettingsPage title="Files">
        <ErrorState
          message="Couldn't load file preferences."
          onRetry={() => setLoadVersion((current) => current + 1)}
          testId="settings-files-load-error"
        />
      </SettingsPage>
    );
  }

  return (
    <SettingsPage title="Files" dataTestId="settings-tab-files">
      <SettingsSection>
        <SettingsGroup>
          <SettingsRow
            label="Auto save"
            htmlFor="settings-files-auto-save-switch"
            description="Save edited file tabs after a short pause and before a tab closes."
            control={
              <ToggleSwitch
                id="settings-files-auto-save-switch"
                checked={state.autoSaveEnabled}
                label="Auto save"
                dataTestId="settings-files-auto-save"
                onChange={handleAutoSaveToggle}
              />
            }
          />
          {codeGraphEnabled && <FilesCodeGraphRows />}
        </SettingsGroup>
      </SettingsSection>

      <DoNotIndexSection
        builtinRows={state.builtinRows}
        customRows={state.customRows}
        saveStatus={state.saveStatus}
        onBuiltinsChange={handleBuiltinsChange}
        onAddCustomGlob={handleAddCustomGlob}
        onRemoveCustomGlob={handleRemoveCustomGlob}
      />

      <FileLabelsSection
        labels={state.fileLabels}
        saveStatus={state.labelsSaveStatus}
        onSave={handleSaveFileLabels}
      />

      <PlanFilesSection />

      <OpenInAppsSection />
    </SettingsPage>
  );
}

interface DoNotIndexSectionProps {
  builtinRows: FilesTabBuiltinRow[];
  customRows: FileIndexingCustomGlob[];
  saveStatus: 'idle' | 'saving' | 'error';
  onBuiltinsChange: (enabledIds: readonly string[]) => void;
  onAddCustomGlob: (pattern: string) => string | null;
  onRemoveCustomGlob: (id: string) => void;
}

/**
 * Do not index: the twelve built-in globs as one quiet multi dropdown, your
 * own patterns as a list, and Add pattern, which opens its field in a
 * dialog.
 */
function DoNotIndexSection({
  builtinRows,
  customRows,
  saveStatus,
  onBuiltinsChange,
  onAddCustomGlob,
  onRemoveCustomGlob,
}: DoNotIndexSectionProps): JSX.Element {
  const [adding, setAdding] = useState(false);
  const [pendingPattern, setPendingPattern] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const closeAdd = useCallback((): void => {
    setAdding(false);
    setPendingPattern('');
    setValidationError(null);
  }, []);

  const handleAdd = useCallback((): void => {
    const error = onAddCustomGlob(pendingPattern);
    if (error) {
      setValidationError(error);
      return;
    }
    closeAdd();
  }, [closeAdd, onAddCustomGlob, pendingPattern]);

  const errorText =
    validationError ?? (saveStatus === 'error' ? SAVE_ERROR_MESSAGE : null);

  return (
    <SettingsSection
      title="Do not index"
      description="Matching files stay in the file explorer but are hidden from Cmd+P and @ file mentions."
      dataTestId="settings-files-do-not-index"
    >
      <SettingsGroup>
        <SettingsRow
          label="Built-in patterns"
          description="Dependency folders, caches and build output."
          control={
            <SettingsMultiSelect
              aria-label="Built-in patterns"
              data-testid="settings-files-do-not-index-builtins"
              options={builtinRows.map((row) => ({
                value: row.id,
                label: row.label,
                testId: `settings-files-builtin-${row.id}`,
              }))}
              values={builtinRows.filter((r) => r.enabled).map((r) => r.id)}
              onValuesChange={onBuiltinsChange}
            />
          }
        >
          {errorText !== null && !adding && (
            <FieldError
              id="settings-files-custom-error"
              data-testid="settings-files-custom-error"
            >
              {errorText}
            </FieldError>
          )}
        </SettingsRow>
        {customRows.map((row) => (
          <SettingsListItemRow
            key={row.id}
            label={<code className="break-all font-mono">{row.pattern}</code>}
            dataTestId={`settings-files-custom-${row.id}`}
            onRemove={() => onRemoveCustomGlob(row.id)}
            removeLabel={`Remove ${row.pattern}`}
          />
        ))}
        <SettingsAddRow
          label="Add pattern"
          aria-haspopup="dialog"
          onClick={() => setAdding(true)}
          data-testid="settings-files-do-not-index-add"
        />
      </SettingsGroup>
      {adding ? (
        <DialogModal
          title="Add pattern"
          maxWidth="md"
          onClose={closeAdd}
          dataTestId="settings-files-custom-dialog"
          footer={
            <>
              <Button
                size="compact"
                onClick={closeAdd}
                data-testid="settings-files-custom-cancel"
              >
                Cancel
              </Button>
              <Button
                size="compact"
                variant="primary"
                onClick={handleAdd}
                data-testid="settings-files-custom-add"
              >
                Add pattern
              </Button>
            </>
          }
        >
          <FormField
            label="Pattern"
            id="settings-files-custom-input-field"
            description="A glob. Files whose path matches it are not indexed."
            error={
              errorText === null ? undefined : (
                <span data-testid="settings-files-custom-error">
                  {errorText}
                </span>
              )
            }
          >
            <SettingsTextField
              mono
              id="settings-files-custom-input-field"
              type="text"
              width="full"
              autoFocus
              value={pendingPattern}
              onChange={(event) => {
                setPendingPattern(event.target.value);
                if (validationError) setValidationError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleAdd();
                }
              }}
              placeholder="**/generated/**"
              aria-invalid={errorText !== null}
              aria-describedby={
                errorText === null
                  ? undefined
                  : 'settings-files-custom-input-field-error'
              }
              data-testid="settings-files-custom-input"
            />
          </FormField>
        </DialogModal>
      ) : null}
    </SettingsSection>
  );
}
