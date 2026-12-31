import {
  type ChangeEvent,
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  EnvironmentConfigView,
  EnvironmentDefinitionView,
  EnvironmentRuntime,
  EnvironmentRuntimeAssignments,
  EnvironmentValue,
  ResolvedEnvironment,
  UserEnvironmentEntryView,
  UserEnvironmentUiMode,
} from '@canopy/desktop-shared/types';
import {
  DEFAULT_ENVIRONMENT_ID_SET,
  resolveEnvironmentVariables,
  validateEnvironmentConfig,
} from '@canopy/desktop-shared/lib/user-environment';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { SecureStorageNotice } from '@/components/auth/SecureStorageNotice';
import {
  Badge,
  Button,
  ConfirmDialog,
  CopyDetailsButton,
  Notice,
  SettingsAddRow,
  Divider,
  SettingsButtonRow,
  SettingsSaveBar,
  FormField,
  DialogModal,
  FieldError,
} from '@canopy/ui-shared/components';
import { Tooltip } from '@canopy/ui-shared';
import { TrashIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  environmentEditorBaseline,
  useEnvironmentsStore,
  type EnvironmentsStoreStatus,
} from '@/stores/environmentsStore';
import { unknownSecureStorageFailure } from '@/lib/secureStorageNotice';
import { useProjectsStore } from '@/stores/projectsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import {
  EnvironmentEncryptionStatusText,
  EnvironmentEncryptionUnavailableNotice,
  EnvironmentVariableEditor,
} from '@/components/environments/EnvironmentVariableEditor';
import { EnvironmentRuntimeSelect } from '@/components/environments/EnvironmentRuntimeSelect';
import {
  EnvironmentUsageList,
  type EnvironmentUsageWorkspace,
} from '@/components/environments/EnvironmentUsageList';
import {
  ParentSelect,
  ResolvedVariablesList,
  UsageKindIndicators,
} from '@/components/environments/EnvironmentListParts';
import {
  ENVIRONMENT_RUNTIMES,
  ENVIRONMENT_RUNTIME_LABEL,
  buildUsageIndicators,
  countUsagesFor,
  descendantIds,
  isReferencedAsParent,
  isReferencedByAssignment,
  makeUntitledEnvironmentId,
  sortEnvironments,
} from '@/components/environments/environment-list-helpers';
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsTextField,
} from './SettingsLayout';

const PAGE_TITLE = 'Environments';
const PAGE_TEST_ID = 'settings-tab-environment';

/** The variable editor's last validation problem, kept with its environment. */
interface EditorValidation {
  readonly environmentId: string;
  readonly message: string;
}

type EnvironmentsSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Everything the environments list, its detail page, its save bar and its
 * dialogs read and change. The config saves as a whole, so one save bar
 * serves the list and the detail and edits survive moving between them.
 */
export interface EnvironmentsSettings {
  readonly data: EnvironmentConfigView | null;
  readonly status: EnvironmentsStoreStatus;
  readonly error: string | null;
  readonly secureStorageFailure: SecureStorageFailure | null;
  readonly storageNoticeFailure: SecureStorageFailure | null;
  readonly encryptionAvailable: boolean;
  readonly sortedEnvironments: readonly EnvironmentDefinitionView[];
  readonly openEnvironment: EnvironmentDefinitionView | undefined;
  readonly cycleBlockedIds: ReadonlySet<string>;
  readonly resolvedPreview: ResolvedEnvironment<EnvironmentValue> | null;
  readonly resolvedSources: ReadonlyMap<string, string>;
  readonly dirty: boolean;
  readonly validationMessage: string | null;
  readonly saveStatus: EnvironmentsSaveStatus;
  readonly saveError: string | null;
  /** The raw save failure, offered through Copy details and never shown. */
  readonly saveErrorDetails: string | null;
  readonly pendingDeleteId: string | null;
  readonly globalDefaultsOpen: boolean;
  readonly deleteBlockedReason: string | null;
  readonly workspaceList: readonly EnvironmentUsageWorkspace[];
  readonly setPendingDeleteId: (id: string | null) => void;
  readonly setGlobalDefaultsOpen: (open: boolean) => void;
  readonly openDetail: (id: string) => void;
  readonly backToList: () => void;
  readonly handleCreate: () => void;
  readonly handleNameChange: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly handleParentChange: (nextParentId: string | null) => void;
  readonly handleVariablesChange: (entries: UserEnvironmentEntryView[]) => void;
  readonly handleUiModeChange: (mode: UserEnvironmentUiMode) => void;
  readonly handleValidationChange: (message: string | null) => void;
  readonly handleGlobalRuntimeChange: (
    runtime: EnvironmentRuntime,
    nextId: string | null,
  ) => void;
  readonly handleSave: () => Promise<void>;
  readonly handleRetry: () => void;
  readonly handleRetryStorage: () => void;
  readonly confirmDelete: () => void;
  readonly handleOpenWorkspaceSettings: (workspaceId: string) => void;
}

/**
 * Settings environments (CAN-4269), now on the Terminal tab: the list of
 * environments, whose first entry is the global runtime defaults, and a
 * drill-in detail for one. The state lives here so the Terminal tab can
 * place the list among its rows and swap the whole page for the detail.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the rows it places
export function useEnvironmentsSettings(): EnvironmentsSettings {
  const data = useEnvironmentsStore((s) => s.data);
  const status = useEnvironmentsStore((s) => s.status);
  const error = useEnvironmentsStore((s) => s.error);
  const secureStorageFailure = useEnvironmentsStore(
    (s) => s.secureStorageFailure,
  );
  const pendingSave = useEnvironmentsStore((s) => s.pendingSave);
  const storageNoticeFailure =
    secureStorageFailure ??
    (pendingSave && error ? unknownSecureStorageFailure('write') : null);
  const encryptionAvailable = useEnvironmentsStore(
    (s) => s.encryptionAvailable,
  );
  const load = useEnvironmentsStore((s) => s.load);
  const save = useEnvironmentsStore((s) => s.save);
  const retryStorageFailure = useEnvironmentsStore(
    (s) => s.retryStorageFailure,
  );
  const selectEnvironment = useEnvironmentsStore((s) => s.selectEnvironment);
  const setLocal = useEnvironmentsStore((s) => s.setLocal);
  const baseline = useEnvironmentsStore((s) => s.environmentBaseline);
  const environmentSaveVersion = useEnvironmentsStore(
    (s) => s.environmentSaveVersion,
  );
  const projects = useProjectsStore((s) => s.projects);
  const openWorkspaceSettings = useNavigationStore(
    (s) => s.openWorkspaceSettings,
  );

  // The store auto-selects an environment on load, so its selection cannot
  // tell the list from the detail. The open environment is local instead.
  const [openEnvironmentId, setOpenEnvironmentId] = useState<string | null>(
    null,
  );
  const [saveStatus, setSaveStatus] = useState<
    'idle' | 'saving' | 'saved' | 'error'
  >('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  // The raw save failure, offered through Copy details and never shown.
  const [saveErrorDetails, setSaveErrorDetails] = useState<string | null>(null);
  const [editorValidation, setEditorValidation] =
    useState<EditorValidation | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [globalDefaultsOpen, setGlobalDefaultsOpen] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const observedSaveVersionRef = useRef(environmentSaveVersion);

  useEffect(() => {
    if (status === 'idle') {
      void load();
    }
  }, [load, status]);

  useEffect(
    () => (): void => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
        // A hidden Settings page keeps its state: end "Saved." now, as the
        // timer would have.
        setSaveStatus((current) => (current === 'saved' ? 'idle' : current));
      }
    },
    [],
  );

  useEffect(() => {
    if (observedSaveVersionRef.current === environmentSaveVersion) return;
    observedSaveVersionRef.current = environmentSaveVersion;
    const { data: currentData, lastSavedEnvironmentData } =
      useEnvironmentsStore.getState();
    if (!lastSavedEnvironmentData) return;
    const savedBaseline = environmentEditorBaseline(lastSavedEnvironmentData);
    if (savedTimerRef.current !== null)
      window.clearTimeout(savedTimerRef.current);
    if (
      currentData &&
      environmentEditorBaseline(currentData) === savedBaseline
    ) {
      setSaveStatus('saved');
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null;
        setSaveStatus((current) => (current === 'saved' ? 'idle' : current));
      }, 1500);
    } else {
      setSaveStatus('idle');
    }
    setSaveError(null);
    setSaveErrorDetails(null);
  }, [environmentSaveVersion]);

  const sortedEnvironments = useMemo(
    () => (data ? sortEnvironments(data.environments) : []),
    [data],
  );

  // Derived on every render, so a reload, retry, or delete that removes the
  // open environment falls back to the list.
  const openEnvironment = useMemo<EnvironmentDefinitionView | undefined>(
    () =>
      openEnvironmentId === null
        ? undefined
        : data?.environments.find(
            (environment) => environment.id === openEnvironmentId,
          ),
    [data, openEnvironmentId],
  );

  const cycleBlockedIds = useMemo(() => {
    if (!data || !openEnvironment) return new Set<string>();
    return descendantIds(data.environments, openEnvironment.id);
  }, [data, openEnvironment]);

  const resolvedPreview = useMemo(() => {
    if (!data || !openEnvironment) return null;
    return resolveEnvironmentVariables(data, openEnvironment.id);
  }, [data, openEnvironment]);

  const resolvedSources = useMemo(() => {
    if (!data || !resolvedPreview) return new Map<string, string>();
    const map = new Map<string, string>();
    // Walk from leaf to ancestor so the closest source wins.
    const chain = [
      ...(resolvedPreview.environmentId ? [resolvedPreview.environmentId] : []),
      ...resolvedPreview.inheritedEnvironmentIds,
    ];
    for (const id of chain) {
      const environment = data.environments.find(
        (candidate) => candidate.id === id,
      );
      if (!environment) continue;
      for (const entry of environment.variables) {
        if (!map.has(entry.key)) {
          map.set(entry.key, environment.name);
        }
      }
    }
    return map;
  }, [data, resolvedPreview]);

  // Compared with the store's saved config, not a mount-time snapshot: edits
  // outlive this tab, which remounts on every Settings open.
  const dirty = useMemo(() => {
    if (!data || baseline === null) return false;
    return environmentEditorBaseline(data) !== baseline;
  }, [baseline, data]);

  // A validation problem outlives its editor: backing out of the detail
  // keeps save blocked, and the message names the environment. Reopening
  // the environment remounts the editor, which reports afresh.
  const validationEnvironment = useMemo(
    () =>
      editorValidation === null
        ? undefined
        : data?.environments.find(
            (environment) => environment.id === editorValidation.environmentId,
          ),
    [data, editorValidation],
  );
  const validationMessage =
    editorValidation === null || validationEnvironment === undefined
      ? null
      : openEnvironment?.id === validationEnvironment.id
        ? editorValidation.message
        : `${validationEnvironment.name}: ${editorValidation.message}`;

  const openDetail = useCallback(
    (id: string): void => {
      setOpenEnvironmentId(id);
      selectEnvironment(id);
    },
    [selectEnvironment],
  );

  const backToList = useCallback((): void => {
    setOpenEnvironmentId(null);
  }, []);

  const updateLocal = useCallback(
    (mutator: (current: EnvironmentConfigView) => EnvironmentConfigView) => {
      const current = useEnvironmentsStore.getState().data;
      if (!current) return;
      const next = mutator(current);
      setLocal(next);
    },
    [setLocal],
  );

  const updateOpenEnvironment = useCallback(
    (
      patch: (
        environment: EnvironmentDefinitionView,
      ) => EnvironmentDefinitionView,
    ): void => {
      if (!openEnvironment) return;
      const now = new Date().toISOString();
      updateLocal((current) => ({
        ...current,
        environments: current.environments.map((environment) =>
          environment.id === openEnvironment.id
            ? { ...patch(environment), updatedAt: now }
            : environment,
        ),
      }));
    },
    [openEnvironment, updateLocal],
  );

  const handleCreate = useCallback((): void => {
    if (!data) return;
    const now = new Date().toISOString();
    const newEnvironment: EnvironmentDefinitionView = {
      id: makeUntitledEnvironmentId(),
      name: 'Untitled environment',
      parentId: null,
      isDefault: false,
      uiMode: 'key-value',
      variables: [],
      createdAt: now,
      updatedAt: now,
    };
    updateLocal((current) => ({
      ...current,
      environments: [...current.environments, newEnvironment],
    }));
    openDetail(newEnvironment.id);
  }, [data, openDetail, updateLocal]);

  const handleNameChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>): void => {
      const nextName = event.target.value;
      updateOpenEnvironment((environment) => ({
        ...environment,
        name: nextName,
      }));
    },
    [updateOpenEnvironment],
  );

  const handleParentChange = useCallback(
    (nextParentId: string | null): void => {
      updateOpenEnvironment((environment) => ({
        ...environment,
        parentId: nextParentId,
      }));
    },
    [updateOpenEnvironment],
  );

  const handleVariablesChange = useCallback(
    (entries: UserEnvironmentEntryView[]): void => {
      updateOpenEnvironment((environment) => ({
        ...environment,
        variables: entries,
      }));
    },
    [updateOpenEnvironment],
  );

  const handleUiModeChange = useCallback(
    (mode: UserEnvironmentUiMode): void => {
      updateOpenEnvironment((environment) => ({
        ...environment,
        uiMode: mode,
      }));
    },
    [updateOpenEnvironment],
  );

  const openEnvironmentIdForValidation = openEnvironment?.id;
  const handleValidationChange = useCallback(
    (message: string | null): void => {
      if (openEnvironmentIdForValidation === undefined) return;
      // An editor that mounts clean only clears its own environment's problem.
      setEditorValidation((current) =>
        message !== null
          ? { environmentId: openEnvironmentIdForValidation, message }
          : current?.environmentId === openEnvironmentIdForValidation
            ? null
            : current,
      );
    },
    [openEnvironmentIdForValidation],
  );

  const handleGlobalRuntimeChange = useCallback(
    (runtime: EnvironmentRuntime, nextId: string | null): void => {
      if (nextId === null) return;
      updateLocal((current) => {
        const globalRuntimes: EnvironmentRuntimeAssignments = {
          ...current.globalRuntimes,
          [runtime]: nextId,
        };
        return {
          ...current,
          globalRuntimes,
        };
      });
    },
    [updateLocal],
  );

  const handleSave = useCallback(async (): Promise<void> => {
    if (!data) return;
    const validation = validateEnvironmentConfig(data);
    if (!validation.ok) {
      setSaveStatus('error');
      setSaveError(validation.message);
      setSaveErrorDetails(null);
      return;
    }
    setSaveStatus('saving');
    setSaveError(null);
    setSaveErrorDetails(null);
    try {
      await save(data);
    } catch (err) {
      setSaveStatus('error');
      setSaveErrorDetails(err instanceof Error ? err.message : null);
    }
  }, [data, save]);

  const handleRetry = useCallback((): void => {
    void load();
  }, [load]);

  const confirmDelete = useCallback((): void => {
    if (!pendingDeleteId) return;
    updateLocal((current) => ({
      ...current,
      environments: current.environments.filter(
        (environment) => environment.id !== pendingDeleteId,
      ),
      workspaceAssignments: current.workspaceAssignments.map((assignment) => {
        const nextRuntimes = { ...assignment.runtimes };
        for (const runtime of ENVIRONMENT_RUNTIMES) {
          if (nextRuntimes[runtime] === pendingDeleteId) {
            delete nextRuntimes[runtime];
          }
        }
        return { ...assignment, runtimes: nextRuntimes };
      }),
    }));
    selectEnvironment(null);
    setOpenEnvironmentId(null);
    setPendingDeleteId(null);
  }, [pendingDeleteId, selectEnvironment, updateLocal]);

  const deleteBlockedReason = useMemo(() => {
    if (!openEnvironment || !data) return null;
    if (
      DEFAULT_ENVIRONMENT_ID_SET.has(openEnvironment.id) ||
      openEnvironment.isDefault
    ) {
      return 'Default environments cannot be deleted.';
    }
    if (isReferencedByAssignment(data, openEnvironment.id)) {
      return 'Assigned environments cannot be deleted. Remove its runtime assignments first.';
    }
    if (isReferencedAsParent(data, openEnvironment.id)) {
      return 'Parent environments cannot be deleted while another environment inherits from them.';
    }
    return null;
  }, [data, openEnvironment]);

  const workspaceList = useMemo<EnvironmentUsageWorkspace[]>(
    () =>
      projects.map((project) => ({
        id: project.id,
        name: getWorkspaceDisplayName(project),
        workspaceKind: project.type === 'cowork' ? 'cowork' : 'code',
      })),
    [projects],
  );

  const handleOpenWorkspaceSettings = useCallback(
    (workspaceId: string): void => {
      // The project dialog would open behind the Settings overlay.
      useNavigationStore.getState().closeSettings();
      openWorkspaceSettings({ workspaceId, initialTab: 'environment' });
    },
    [openWorkspaceSettings],
  );

  const handleRetryStorage = useCallback((): void => {
    setSaveStatus('idle');
    setSaveError(null);
    setSaveErrorDetails(null);
    void retryStorageFailure().catch((err: unknown) => {
      setSaveStatus('error');
      setSaveErrorDetails(err instanceof Error ? err.message : null);
    });
  }, [retryStorageFailure]);

  return {
    data,
    status,
    error,
    secureStorageFailure,
    storageNoticeFailure,
    encryptionAvailable,
    sortedEnvironments,
    openEnvironment,
    cycleBlockedIds,
    resolvedPreview,
    resolvedSources,
    dirty,
    validationMessage,
    saveStatus,
    saveError,
    saveErrorDetails,
    pendingDeleteId,
    globalDefaultsOpen,
    deleteBlockedReason,
    workspaceList,
    setPendingDeleteId,
    setGlobalDefaultsOpen,
    openDetail,
    backToList,
    handleCreate,
    handleNameChange,
    handleParentChange,
    handleVariablesChange,
    handleUiModeChange,
    handleValidationChange,
    handleGlobalRuntimeChange,
    handleSave,
    handleRetry,
    handleRetryStorage,
    confirmDelete,
    handleOpenWorkspaceSettings,
  };
}

interface EnvironmentsPartProps {
  readonly settings: EnvironmentsSettings;
}

/** The secure storage notice for a failed read or write of secret values. */
export function EnvironmentsStorageNotice({
  settings,
}: EnvironmentsPartProps): JSX.Element {
  return (
    <SecureStorageNotice
      failure={settings.storageNoticeFailure}
      retrying={settings.status === 'saving' || settings.status === 'loading'}
      onRetry={settings.handleRetryStorage}
    />
  );
}

/**
 * The save bar. On the detail page it always shows; on the list (`whenNeeded`)
 * only while there is something to save or say.
 */
export function EnvironmentsSaveBar({
  settings,
  whenNeeded = false,
}: EnvironmentsPartProps & {
  readonly whenNeeded?: boolean;
}): JSX.Element | null {
  const {
    dirty,
    validationMessage,
    saveStatus,
    saveError,
    saveErrorDetails,
    storageNoticeFailure,
    status,
  } = settings;
  if (
    whenNeeded &&
    !dirty &&
    validationMessage === null &&
    saveStatus === 'idle'
  ) {
    return null;
  }
  return (
    <SettingsSaveBar
      dataTestId="environments-save-bar"
      status={
        <div className="flex flex-wrap items-center gap-2">
          {dirty && (
            <span data-testid="environments-unsaved">Unsaved changes</span>
          )}
          {validationMessage !== null && (
            <FieldError
              id="environments-validation"
              data-testid="environments-validation"
            >
              {validationMessage}
            </FieldError>
          )}
        </div>
      }
      actions={
        <>
          {saveStatus === 'saved' && (
            <span
              className="text-xs fg-secondary"
              data-testid="environments-save-status"
            >
              Saved.
            </span>
          )}
          {saveStatus === 'error' && !storageNoticeFailure && (
            <Notice
              intent="attention"
              data-testid="environments-save-error"
              {...(saveErrorDetails === null
                ? {}
                : {
                    actions: (
                      <CopyDetailsButton
                        details={saveErrorDetails}
                        data-testid="environments-save-error-copy-details"
                      />
                    ),
                  })}
            >
              {saveError ?? "Couldn't save environment changes."}
            </Notice>
          )}
          <Button
            size="compact"
            variant="primary"
            onClick={() => {
              void settings.handleSave();
            }}
            disabled={
              saveStatus === 'saving' ||
              validationMessage !== null ||
              status === 'loading'
            }
            data-testid="environments-save"
          >
            {saveStatus === 'saving' ? 'Saving…' : 'Save changes'}
          </Button>
        </>
      }
    />
  );
}

/** The global runtime defaults dialog and the delete confirmation. */
export function EnvironmentsDialogs({
  settings,
}: EnvironmentsPartProps): JSX.Element | null {
  const { data, openEnvironment, pendingDeleteId } = settings;
  if (!data) return null;
  return (
    <>
      {settings.globalDefaultsOpen && (
        <DialogModal
          onClose={() => settings.setGlobalDefaultsOpen(false)}
          title="Global defaults"
          subtitle="Used when a project does not assign its own environment."
          maxWidth="md"
          dataTestId="environments-global-defaults-modal"
          footer={
            <Button
              size="compact"
              variant="secondary"
              onClick={() => settings.setGlobalDefaultsOpen(false)}
              data-testid="environments-global-defaults-close"
            >
              Done
            </Button>
          }
        >
          <div
            className="flex flex-col gap-4"
            data-testid="environments-global-runtimes"
          >
            {ENVIRONMENT_RUNTIMES.map((runtime) => (
              <FormField
                key={runtime}
                label={ENVIRONMENT_RUNTIME_LABEL[runtime]}
              >
                <EnvironmentRuntimeSelect
                  variant="settings"
                  environments={settings.sortedEnvironments}
                  value={data.globalRuntimes[runtime]}
                  onChange={(next) =>
                    settings.handleGlobalRuntimeChange(runtime, next)
                  }
                  testId={`environments-global-runtime-${runtime}`}
                  ariaLabel={`${ENVIRONMENT_RUNTIME_LABEL[runtime]} global default`}
                />
              </FormField>
            ))}
          </div>
        </DialogModal>
      )}
      {pendingDeleteId && openEnvironment && (
        <ConfirmDialog
          title={`Delete environment “${openEnvironment.name}”?`}
          message="This cannot be undone."
          confirmLabel="Delete environment"
          destructive
          onConfirm={settings.confirmDelete}
          onCancel={() => settings.setPendingDeleteId(null)}
          confirmTestId="environments-delete-confirm"
          cancelTestId="environments-delete-cancel"
        />
      )}
    </>
  );
}

/** The runtimes the global defaults name, as one quiet line. */
function globalDefaultsSummary(
  data: EnvironmentConfigView,
): string | undefined {
  const names = ENVIRONMENT_RUNTIMES.map((runtime) => {
    const id = data.globalRuntimes[runtime];
    return data.environments.find((environment) => environment.id === id)?.name;
  }).filter((name): name is string => name !== undefined);
  const unique = Array.from(new Set(names));
  return unique.length === 0 ? undefined : unique.join(', ');
}

/**
 * The Environments rows of a settings group: New environment, then the
 * global defaults, then every environment. Each environment opens its
 * detail. The add row leads the list, though `SettingsAddRow` is documented
 * as a list's last row: Daniil's call (2026-11-30), matching New preset.
 * While the list cannot load, a row says so and offers Try again instead.
 */
export function EnvironmentsRows({
  settings,
}: EnvironmentsPartProps): JSX.Element {
  const { data, status, error, sortedEnvironments } = settings;
  return (
    <>
      {status === 'error' && !data ? (
        <SettingsRow
          label="Couldn't load environments."
          description={error ?? undefined}
          dataTestId="environments-list"
          control={
            <Button
              size="compact"
              variant="secondary"
              onClick={settings.handleRetry}
              data-testid="environments-retry"
            >
              Try again
            </Button>
          }
        />
      ) : (
        <SettingsAddRow
          label="New environment"
          onClick={settings.handleCreate}
          disabled={!data}
          data-testid="environments-new-environment"
        />
      )}
      {data && (
        <SettingsButtonRow
          trailing="open"
          onClick={() => settings.setGlobalDefaultsOpen(true)}
          data-testid="environments-open-global-defaults"
          label="Global defaults"
          description="Used when a project does not assign its own environment."
          meta={
            <span className="max-w-48 truncate text-xs fg-secondary">
              {globalDefaultsSummary(data)}
            </span>
          }
        />
      )}
      {data &&
        sortedEnvironments.map((environment) => (
          <EnvironmentListRow
            key={environment.id}
            environment={environment}
            config={data}
            workspaces={settings.workspaceList}
            onOpen={settings.openDetail}
          />
        ))}
    </>
  );
}

/**
 * One environment, in a dialog over the list that named it: its name and
 * parent, its variables, and where it is used (Daniil, 2026-11-26; it was a
 * page that replaced the list). Parts that have nothing to say are left out:
 * the values after inheritance show only while a parent adds a variable this
 * environment does not set (otherwise they are the list above), and Delete
 * shows only for an environment that can ever be deleted.
 *
 * The config saves as a whole, so the footer's Save changes saves every
 * pending edit; with nothing to save, the footer's one action is Done.
 * Closing keeps unsaved edits pending; the list's own save bar then offers
 * them.
 */
export function EnvironmentDetailDialog({
  settings,
}: EnvironmentsPartProps): JSX.Element | null {
  const {
    data,
    openEnvironment,
    secureStorageFailure,
    encryptionAvailable,
    deleteBlockedReason,
    validationMessage,
    saveStatus,
    saveError,
    saveErrorDetails,
    storageNoticeFailure,
  } = settings;
  if (!data || !openEnvironment) return null;
  const ownKeys = new Set(
    openEnvironment.variables.map((variable) => variable.key),
  );
  const inheritsVariables =
    settings.resolvedPreview !== null &&
    Object.keys(settings.resolvedPreview.applied).some(
      (key) => !ownKeys.has(key),
    );
  // A default environment is never deletable, so it has no Delete to offer.
  const builtIn =
    DEFAULT_ENVIRONMENT_ID_SET.has(openEnvironment.id) ||
    openEnvironment.isDefault;
  return (
    <DialogModal
      title={openEnvironment.name}
      subtitle="Variables given to what this app runs."
      // A compact dialog: one column of fields (Daniil, 2026-11-30).
      maxWidth="md"
      onClose={settings.backToList}
      dataTestId={PAGE_TEST_ID}
      footer={
        <>
          {validationMessage !== null && (
            <FieldError
              id="environments-validation"
              data-testid="environments-validation"
            >
              {validationMessage}
            </FieldError>
          )}
          {saveStatus === 'saved' && (
            <span
              className="text-xs fg-secondary"
              data-testid="environments-save-status"
            >
              Saved.
            </span>
          )}
          {/* One completing action, never two (Daniil, 2026-11-30): Save
              changes while there are edits (or a save is running), Done
              once there is nothing left to save. The × and Escape close
              either way, keeping unsaved edits for the list's save bar. */}
          {settings.dirty || saveStatus === 'saving' ? (
            <Button
              size="compact"
              variant="primary"
              onClick={() => {
                void settings.handleSave();
              }}
              disabled={
                saveStatus === 'saving' ||
                validationMessage !== null ||
                settings.status === 'loading'
              }
              data-testid="environments-save"
            >
              {saveStatus === 'saving' ? 'Saving…' : 'Save changes'}
            </Button>
          ) : (
            <Button
              size="compact"
              variant="primary"
              onClick={settings.backToList}
              data-testid="environments-detail-done"
            >
              Done
            </Button>
          )}
        </>
      }
    >
      {/* Sections split by dividers (Daniil, 2026-11-30): the name and
          parent, the variables, where it is used, then Delete in its own
          box. 20px around each divider, more than the space inside a
          section, so each field's hints and actions read as its own. The
          dialog still fits a 900px window unscrolled. */}
      <div className="flex flex-col gap-5" data-testid="environments-detail">
        <EnvironmentsStorageNotice settings={settings} />
        {saveStatus === 'error' && !storageNoticeFailure && (
          <Notice
            intent="attention"
            data-testid="environments-save-error"
            {...(saveErrorDetails === null
              ? {}
              : {
                  actions: (
                    <CopyDetailsButton
                      details={saveErrorDetails}
                      data-testid="environments-save-error-copy-details"
                    />
                  ),
                })}
          >
            {saveError ?? "Couldn't save environment changes."}
          </Notice>
        )}
        <div className="flex flex-col gap-4">
          <FormField label="Name" id="environments-name">
            <SettingsTextField
              id="environments-name"
              width="full"
              value={openEnvironment.name}
              onChange={settings.handleNameChange}
              data-testid="environments-name-input"
            />
          </FormField>
          <FormField label="Inherits from" id="environments-parent">
            <ParentSelect
              id="environments-parent"
              environments={data.environments}
              blockedIds={settings.cycleBlockedIds}
              currentId={openEnvironment.id}
              value={openEnvironment.parentId}
              onChange={settings.handleParentChange}
            />
          </FormField>
        </div>
        <Divider />
        {/* The section heads itself: "Variables" and where values are
            kept on the left, the Key-Value / Bulk switch on the right
            (Daniil, 2026-11-30). On the dialog itself, never a box. */}
        <div
          className="flex w-full min-w-0 flex-col gap-2"
          data-testid="environments-variables-group"
        >
          {!secureStorageFailure && !encryptionAvailable ? (
            <EnvironmentEncryptionUnavailableNotice />
          ) : null}
          <EnvironmentVariableEditor
            encryptionStatus="host"
            key={openEnvironment.id}
            title="Variables"
            {...(!secureStorageFailure && encryptionAvailable
              ? { description: <EnvironmentEncryptionStatusText /> }
              : {})}
            variables={openEnvironment.variables}
            uiMode={openEnvironment.uiMode}
            encryptionAvailable={encryptionAvailable}
            storageFailure={secureStorageFailure}
            onVariablesChange={settings.handleVariablesChange}
            onUiModeChange={settings.handleUiModeChange}
            onValidationChange={settings.handleValidationChange}
            testId="environments-variable-editor"
          />
        </div>
        {inheritsVariables ? (
          <FormField
            label="With inherited variables"
            description="What a process gets."
          >
            <div className="flex w-full min-w-0 flex-col">
              <ResolvedVariablesList
                resolved={settings.resolvedPreview}
                sources={settings.resolvedSources}
              />
            </div>
          </FormField>
        ) : null}
        <Divider />
        <FormField label="Used by">
          <div className="flex w-full min-w-0 flex-col">
            <EnvironmentUsageList
              environmentId={openEnvironment.id}
              config={data}
              workspaces={settings.workspaceList}
              onSelectEnvironment={settings.openDetail}
              onOpenGlobalDefaults={() => settings.setGlobalDefaultsOpen(true)}
              onOpenWorkspaceSettings={settings.handleOpenWorkspaceSettings}
            />
          </div>
        </FormField>
        {/* Deleting is its own section at the end, after a divider like the
            others: a quiet red action with its trash mark, built like Add
            variable and on the same left edge (Daniil, 2026-11-30). A
            default environment is never deletable, so it has no section. */}
        {builtIn ? null : (
          <>
            <Divider />
            <Tooltip
              label={deleteBlockedReason}
              suppressed={deleteBlockedReason === null}
            >
              <Button
                className="-ml-2.5 self-start"
                size="compact"
                variant="ghost-destructive"
                leadingIcon
                onClick={() => settings.setPendingDeleteId(openEnvironment.id)}
                disabled={deleteBlockedReason !== null}
                data-testid="environments-delete"
              >
                <TrashIcon size="sm" aria-hidden />
                Delete environment
              </Button>
            </Tooltip>
          </>
        )}
      </div>
    </DialogModal>
  );
}

/**
 * The former Environments page, kept for its old mount: Settings now opens
 * the Terminal tab for the `environment` section, where the same list sits.
 */
export function EnvironmentsTab(): JSX.Element {
  const settings = useEnvironmentsSettings();
  return (
    <SettingsPage title={PAGE_TITLE} dataTestId="settings-tab-environments">
      <EnvironmentsStorageNotice settings={settings} />
      <SettingsGroup>
        <EnvironmentsRows settings={settings} />
      </SettingsGroup>
      {/* The open environment's dialog has its own Save changes. */}
      {settings.openEnvironment ? null : (
        <EnvironmentsSaveBar settings={settings} whenNeeded />
      )}
      <EnvironmentDetailDialog settings={settings} />
      <EnvironmentsDialogs settings={settings} />
    </SettingsPage>
  );
}

interface EnvironmentListRowProps {
  environment: EnvironmentDefinitionView;
  config: EnvironmentConfigView;
  workspaces: ReadonlyArray<EnvironmentUsageWorkspace>;
  onOpen: (id: string) => void;
}

/** One environment in the list. The whole row opens its detail. */
function EnvironmentListRow({
  environment,
  config,
  workspaces,
  onOpen,
}: EnvironmentListRowProps): JSX.Element {
  const usageCount = countUsagesFor(config, environment.id);
  const indicators = buildUsageIndicators(config, environment.id, workspaces);
  const parent = config.environments.find(
    (candidate) => candidate.id === environment.parentId,
  );
  return (
    <SettingsButtonRow
      trailing="open"
      onClick={() => onOpen(environment.id)}
      data-testid={`environments-list-row-${environment.id}`}
      label={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{environment.name}</span>
          {environment.isDefault && <Badge>Default</Badge>}
        </span>
      }
      description={parent ? `Inherits ${parent.name}` : undefined}
      meta={
        <>
          <UsageKindIndicators
            environmentId={environment.id}
            indicators={indicators}
          />
          <span className="text-xs fg-secondary">
            {usageCount} {usageCount === 1 ? 'use' : 'uses'}
          </span>
        </>
      }
    />
  );
}
