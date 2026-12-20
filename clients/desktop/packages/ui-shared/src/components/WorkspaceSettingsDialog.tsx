'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  MIN_ARCHIVE_RETENTION_DAYS,
  MAX_ARCHIVE_RETENTION_DAYS,
} from '@canopy/protocol/archive-retention';
import { WORKSPACE_LABEL } from '@canopy/protocol';
import { Button } from '../primitives/Button';
import { ColorSwatchPicker } from './ColorSwatchPicker';
import { ProjectSettingsWindow } from './ProjectSettingsWindow';
import type { ProjectAvatarBadgeProps } from './ProjectAvatarBadge';
import { ProjectAvatarBadge } from './ProjectAvatarBadge';
import { SettingsPageColumn } from './settings/SettingsPageColumn';
import { PageHeader } from '../primitives/PageHeader';
import { InstructionsEditor } from './InstructionsEditor';
import { FieldError, Select, TextArea, TextInput } from '../primitives/Field';
import { SettingsDangerConfirmBlock } from './SettingsDangerConfirmBlock';
import { SettingsSaveStatus } from './SettingsSaveStatus';
import { ErrorBanner } from '../primitives/StatusBlocks';
import { StatusLabel } from '../primitives/StatusLabel';
import { SettingsRowsGroup, SettingsRowsRow } from './settings/SettingsRows';
import {
  useProjectAppearance,
  saveProjectAppearance,
} from './project-badge-preference';
import { WORKSPACE_COLOR_PALETTE } from './workspace-color-palette';

export { WORKSPACE_COLOR_PALETTE };

export const WORKSPACE_SCRIPT_PHASES = [
  { key: 'setup', label: 'Setup' },
  { key: 'launch', label: 'Launch' },
  { key: 'teardown', label: 'Teardown' },
] as const;

export type WorkspaceSettingsTab =
  | 'details'
  | 'claude-md'
  | 'scripts'
  | 'danger';

export interface WorkspaceSettingsValues {
  readonly defaultModelDefinitionId?: string | null;
  readonly deletionRetentionDays?: number;
  readonly name: string;
  readonly description?: string;
  readonly color?: string;
  readonly content: string;
  readonly scripts: Record<string, string>;
}

export interface WorkspaceSettingsExtraTab {
  readonly id: string;
  readonly label: string;
  readonly content:
    | ReactNode
    | ((values: WorkspaceSettingsValues) => ReactNode);
}

export interface WorkspaceSettingsContentCopy {
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly placeholder?: string;
}

export interface WorkspaceSettingsDangerCopy {
  readonly title?: string;
  readonly description?: ReactNode;
  /** Shown while the removal awaits confirmation. */
  readonly confirmDescription?: ReactNode;
  readonly triggerLabel?: string;
  readonly confirmLabel?: string;
  readonly confirmInProgressLabel?: string;
}

export interface WorkspaceSettingsDialogTestIds {
  readonly defaultModel?: string;
  readonly dialog?: string;
  readonly nameInput?: string;
  readonly descriptionInput?: string;
  readonly colorSwatches?: string;
  readonly claudeMdTextarea?: string;
  readonly scriptInput?: (key: string) => string;
  readonly danger?: string;
  readonly secondaryDanger?: string;
  readonly retentionInput?: string;
  readonly error?: string;
  readonly save?: string;
  readonly saved?: string;
}

export interface WorkspaceSettingsDialogProps {
  readonly modelOptions?: readonly {
    readonly id: string;
    readonly label: string;
    readonly disabled?: boolean;
  }[];
  readonly modelsLoading?: boolean;
  readonly modelsError?: string;
  /**
   * The subtitle naming the project. A node, so a host can keep a
   * user-authored name out of session replay.
   */
  readonly workspaceName: ReactNode;
  readonly projectIdentity?: Omit<ProjectAvatarBadgeProps, 'color'>;
  readonly initialValues: WorkspaceSettingsValues;
  /**
   * What the deletion retention field keeps: chats (the default, for chat
   * projects) or worktrees (a code project, as desktop project settings word
   * it).
   */
  readonly retentionNoun?: 'chats' | 'worktrees';
  readonly tabs?: readonly WorkspaceSettingsTab[];
  readonly showDescription?: boolean;
  readonly tabLabels?: Partial<Record<WorkspaceSettingsTab, string>>;
  readonly claudeMdCopy?: WorkspaceSettingsContentCopy;
  readonly extraTabs?: readonly WorkspaceSettingsExtraTab[];
  /**
   * Tab to open on. Used by entry points that route straight to one tab (the
   * sidebar's `Share template` item). Ignored when it names no visible tab.
   */
  readonly initialTab?: string;
  readonly dangerCopy?: WorkspaceSettingsDangerCopy;
  readonly dangerVariant?: 'destructive' | 'warning';
  readonly secondaryDanger?: {
    copy: WorkspaceSettingsDangerCopy;
    onConfirm: () => Promise<void>;
  };
  readonly palette?: readonly string[];
  readonly scriptPhases?: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
  }>;
  /** Host content after the lifecycle commands on the Scripts tab. */
  readonly scriptsAccessory?: ReactNode;
  readonly onSave: (values: WorkspaceSettingsValues) => Promise<void>;
  readonly onDelete?: () => Promise<void>;
  readonly onClose: () => void;
  readonly testIds?: WorkspaceSettingsDialogTestIds;
}

const DEFAULT_TABS: readonly WorkspaceSettingsTab[] = [
  'details',
  'claude-md',
  'scripts',
  'danger',
];

interface WorkspaceSettingsPageTab {
  readonly id: string;
  readonly label: string;
}

const TAB_LABELS: Readonly<
  Record<WorkspaceSettingsTab, WorkspaceSettingsPageTab>
> = {
  details: { id: 'details', label: 'General' },
  'claude-md': { id: 'claude-md', label: 'CLAUDE.md' },
  scripts: { id: 'scripts', label: 'Scripts' },
  // Removing lives in the last rows of General, not in a tab of its own.
  danger: { id: 'danger', label: 'Danger' },
};

function isBuiltInTabId(id: string): id is WorkspaceSettingsTab {
  return Object.prototype.hasOwnProperty.call(TAB_LABELS, id);
}

/**
 * A host's settings failure that carries a server's reason. `message` is our
 * own sentence and renders; `details` is the raw reason, which never renders
 * and is offered through `Copy details` (settings never show server text).
 * Hosts throw a plain `Error` for copy of their own, such as validation.
 */
export class WorkspaceSettingsFailure extends Error {
  readonly details: string | undefined;

  constructor(message: string, details?: string) {
    super(message);
    this.name = 'WorkspaceSettingsFailure';
    this.details = details;
  }
}

interface DialogFailure {
  readonly message: string;
  readonly details?: string;
}

function failureFrom(error: unknown, fallback: string): DialogFailure {
  const message =
    error instanceof Error && error.message.trim() ? error.message : fallback;
  return error instanceof WorkspaceSettingsFailure &&
    error.details !== undefined
    ? { message, details: error.details }
    : { message };
}

// Keep the full page in place while hosted projects resolve their settings.
export function WorkspaceSettingsPending({
  onClose,
  error,
  dataTestId,
  name,
}: {
  readonly onClose: () => void;
  readonly error: DialogFailure | null;
  readonly dataTestId: string;
  readonly name?: string;
}): JSX.Element {
  return (
    <ProjectSettingsWindow
      onClose={onClose}
      projectName={name ?? 'Project settings'}
      projectIcon={null}
      pages={[]}
      activePage="details"
      onNavigate={() => {}}
      dataTestId={dataTestId}
    >
      <SettingsPageColumn>
        {error ? (
          <ErrorBanner
            errorSource={dataTestId + '-load'}
            className=""
            error={error.message}
            details={error.details}
          />
        ) : (
          <div role="status" className="text-s fg-secondary">
            Loading project settings…
          </div>
        )}
      </SettingsPageColumn>
    </ProjectSettingsWindow>
  );
}
export function WorkspaceSettingsDialog({
  workspaceName,
  projectIdentity = { kind: 'cowork' },
  modelOptions,
  modelsLoading = false,
  modelsError,
  initialValues: storedValues,
  retentionNoun = 'chats',
  tabs = DEFAULT_TABS,
  showDescription = false,
  tabLabels,
  claudeMdCopy,
  extraTabs = [],
  initialTab,
  dangerCopy,
  dangerVariant,
  secondaryDanger,
  palette = WORKSPACE_COLOR_PALETTE,
  scriptPhases = WORKSPACE_SCRIPT_PHASES,
  scriptsAccessory,
  onSave,
  onDelete,
  onClose,
  testIds,
}: WorkspaceSettingsDialogProps): JSX.Element {
  const appearance = useProjectAppearance(projectIdentity.workspaceId);
  const initialValues = {
    ...storedValues,
    color: storedValues.color ?? appearance?.color,
  };
  const validExtraTabs = extraTabs.filter((tab) => !isBuiltInTabId(tab.id));
  const builtInTabs = tabs
    .filter((tab) => tab !== 'danger')
    .map((tab) => ({
      ...TAB_LABELS[tab],
      label: tabLabels?.[tab] ?? TAB_LABELS[tab].label,
    }));
  const visibleTabs: ReadonlyArray<WorkspaceSettingsPageTab> = [
    ...builtInTabs,
    ...validExtraTabs.map(({ id, label }) => ({ id, label })),
  ];
  // The old Danger tab now opens General, where removing lives.
  const requestedTab = initialTab === 'danger' ? 'details' : initialTab;
  const [activeTab, setActiveTab] = useState<string>(
    (requestedTab !== undefined &&
    visibleTabs.some((tab) => tab.id === requestedTab)
      ? requestedTab
      : visibleTabs[0]?.id) ?? 'details',
  );
  const idPrefix = useId();
  const nameInputId = `${idPrefix}-name`;
  const descriptionInputId = `${idPrefix}-description`;
  const retentionInputId = `${idPrefix}-retention`;
  const retentionErrorId = `${idPrefix}-retention-error`;
  const scriptInputIdPrefix = `${idPrefix}-script`;
  const [defaultModelDefinitionId, setDefaultModelDefinitionId] = useState(
    initialValues.defaultModelDefinitionId ?? null,
  );
  const [name, setName] = useState(initialValues.name);
  const metadataBaselineRef = useRef({
    name: initialValues.name,
    color: initialValues.color,
  });
  const nameValueRef = useRef(initialValues.name);
  const colorValueRef = useRef(initialValues.color);
  const nameDirtyRef = useRef(false);
  const colorDirtyRef = useRef(false);
  const nameEditVersionRef = useRef(0);
  const colorEditVersionRef = useRef(0);
  const nameSavingVersionRef = useRef<number | null>(null);
  const colorSavingVersionRef = useRef<number | null>(null);
  const includeDescription =
    showDescription || initialValues.description !== undefined;
  const [description, setDescription] = useState(
    initialValues.description ?? '',
  );
  const [deletionRetentionDays, setDeletionRetentionDays] = useState(
    initialValues.deletionRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS,
  );
  const [secondaryConfirming, setSecondaryConfirming] = useState(false);
  const [secondaryWorking, setSecondaryWorking] = useState(false);
  const [color, setColor] = useState(initialValues.color);
  const [content, setContent] = useState(initialValues.content);
  const [scripts, setScripts] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      scriptPhases.map(({ key }) => [key, initialValues.scripts[key] ?? '']),
    ),
  );
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<DialogFailure | null>(null);
  const [retentionErrorShown, setRetentionErrorShown] = useState(false);

  useEffect(() => {
    metadataBaselineRef.current = {
      name: initialValues.name,
      color: initialValues.color,
    };
    if (
      !nameDirtyRef.current ||
      nameValueRef.current.trim() === initialValues.name
    ) {
      nameDirtyRef.current = false;
      nameValueRef.current = initialValues.name;
      setName(initialValues.name);
    }
    if (
      !colorDirtyRef.current ||
      colorValueRef.current === initialValues.color
    ) {
      colorDirtyRef.current = false;
      colorValueRef.current = initialValues.color;
      setColor(initialValues.color);
    }
  }, [initialValues.color, initialValues.name]);

  const working = saving || deleting || secondaryWorking;
  const trimmedName = name.trim();
  const retentionInvalid =
    initialValues.deletionRetentionDays !== undefined &&
    (!Number.isInteger(deletionRetentionDays) ||
      deletionRetentionDays < MIN_ARCHIVE_RETENTION_DAYS ||
      deletionRetentionDays > MAX_ARCHIVE_RETENTION_DAYS);
  // Shown after a save attempt, then cleared as soon as the value is fixed.
  const showRetentionError = retentionErrorShown && retentionInvalid;
  const displayedRetentionDays = Number.isFinite(deletionRetentionDays)
    ? deletionRetentionDays
    : DEFAULT_ARCHIVE_RETENTION_DAYS;
  const currentValues: WorkspaceSettingsValues = {
    ...(modelOptions === undefined ? {} : { defaultModelDefinitionId }),
    name: trimmedName,
    ...(includeDescription ? { description } : {}),
    color,
    content,
    scripts,
    ...(initialValues.deletionRetentionDays !== undefined
      ? { deletionRetentionDays: displayedRetentionDays }
      : {}),
  };
  const activeExtraTab = validExtraTabs.find((tab) => tab.id === activeTab);

  // Saving deliberately does NOT close the dialog. These settings span several
  // tabs and switching tabs does not persist anything, so closing on Save made
  // every multi-tab edit a reopen-and-save-again loop. The dialog stays put and
  // confirms in place until the user goes back.
  const save = async (): Promise<void> => {
    if (working || !trimmedName) return;
    if (retentionInvalid) {
      // The error shows under its field, so bring that page forward.
      setFailure(null);
      setRetentionErrorShown(true);
      setActiveTab('details');
      return;
    }
    setSaving(true);
    setFailure(null);
    setJustSaved(false);
    const nameEditVersion = nameEditVersionRef.current;
    const colorEditVersion = colorEditVersionRef.current;
    nameSavingVersionRef.current = nameEditVersion;
    colorSavingVersionRef.current = colorEditVersion;
    const metadataBaseline = metadataBaselineRef.current;
    try {
      await onSave({
        ...(modelOptions === undefined ? {} : { defaultModelDefinitionId }),
        name: trimmedName,
        ...(includeDescription ? { description } : {}),
        color,
        content,
        scripts,
        ...(initialValues.deletionRetentionDays !== undefined
          ? { deletionRetentionDays }
          : {}),
      });
      // Once metadata owns the color, a cleared swatch must stay cleared.
      if (
        projectIdentity.workspaceId &&
        appearance?.color &&
        (color !== appearance.color || storedValues.color !== undefined)
      ) {
        saveProjectAppearance(projectIdentity.workspaceId, {
          glyph: appearance.glyph ?? 'folder',
        });
      }
      if (nameEditVersionRef.current === nameEditVersion) {
        nameDirtyRef.current = false;
        if (metadataBaselineRef.current.name !== metadataBaseline.name) {
          nameValueRef.current = metadataBaselineRef.current.name;
          setName(metadataBaselineRef.current.name);
        }
      }
      if (colorEditVersionRef.current === colorEditVersion) {
        colorDirtyRef.current = false;
        if (metadataBaselineRef.current.color !== metadataBaseline.color) {
          colorValueRef.current = metadataBaselineRef.current.color;
          setColor(metadataBaselineRef.current.color);
        }
      }
      setJustSaved(true);
    } catch (saveError: unknown) {
      setFailure(failureFrom(saveError, "Couldn't save settings."));
    } finally {
      nameSavingVersionRef.current = null;
      colorSavingVersionRef.current = null;
      setSaving(false);
    }
  };

  // Enter saves from the dialog's own single-line fields. Not a <form>: host
  // pages (plugin pickers, repositories) would inherit its Enter and submit.
  const saveOnEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void save();
  };

  const remove = async (): Promise<void> => {
    if (!onDelete || working) return;
    setDeleting(true);
    setFailure(null);
    try {
      await onDelete();
      onClose();
    } catch (deleteError: unknown) {
      setFailure(
        failureFrom(
          deleteError,
          `Couldn't delete ${WORKSPACE_LABEL.toLowerCase()}.`,
        ),
      );
      setDeleting(false);
      setConfirming(false);
    }
  };

  const showManage =
    onDelete !== undefined &&
    (activeTab === 'details' ||
      (!visibleTabs.some((tab) => tab.id === 'details') &&
        activeTab === visibleTabs[0]?.id));

  const nameField = (
    <TextInput
      id={nameInputId}
      density="settings"
      value={name}
      onChange={(event) => {
        const nextName = event.target.value;
        setJustSaved(false);
        nameEditVersionRef.current += 1;
        nameValueRef.current = nextName;
        nameDirtyRef.current =
          nextName.trim() !== metadataBaselineRef.current.name ||
          (nameSavingVersionRef.current !== null &&
            nameEditVersionRef.current !== nameSavingVersionRef.current);
        setName(nextName);
      }}
      onKeyDown={saveOnEnter}
      data-testid={testIds?.nameInput}
    />
  );

  // Removing is the quiet last row of General: a danger text button that
  // confirms in place, never a titled card of its own.
  const removeRows = showManage ? (
    <>
      <div data-testid={testIds?.danger}>
        <SettingsDangerConfirmBlock
          surface="row"
          title={dangerCopy?.title ?? `Delete ${WORKSPACE_LABEL.toLowerCase()}`}
          description={
            confirming
              ? (dangerCopy?.confirmDescription ?? "This can't be undone.")
              : (dangerCopy?.description ??
                `Removes it and every worktree, chat and summary it owns on the desktop.`)
          }
          triggerLabel={dangerCopy?.triggerLabel ?? 'Delete…'}
          confirmLabel={dangerCopy?.confirmLabel ?? 'Delete'}
          confirmInProgressLabel={
            dangerCopy?.confirmInProgressLabel ?? 'Deleting…'
          }
          variant={dangerVariant}
          triggerDisabled={working}
          confirming={confirming}
          onConfirmStart={() => setConfirming(true)}
          onConfirmCancel={() => setConfirming(false)}
          onConfirm={() => void remove()}
          isWorking={deleting}
        />
      </div>
      {secondaryDanger && (
        <div data-testid={testIds?.secondaryDanger}>
          <SettingsDangerConfirmBlock
            surface="row"
            title={secondaryDanger.copy.title ?? 'Delete workspace'}
            description={secondaryDanger.copy.description}
            triggerLabel={secondaryDanger.copy.triggerLabel ?? 'Delete…'}
            confirmLabel={secondaryDanger.copy.confirmLabel ?? 'Delete'}
            confirmInProgressLabel={
              secondaryDanger.copy.confirmInProgressLabel ?? 'Deleting…'
            }
            triggerDisabled={working}
            confirming={secondaryConfirming}
            onConfirmStart={() => setSecondaryConfirming(true)}
            onConfirmCancel={() => setSecondaryConfirming(false)}
            isWorking={secondaryWorking}
            onConfirm={() => {
              if (working) return;
              setSecondaryWorking(true);
              setFailure(null);
              void secondaryDanger
                .onConfirm()
                .then(onClose)
                .catch((error: unknown) => {
                  setFailure(failureFrom(error, "Couldn't delete workspace."));
                  setSecondaryConfirming(false);
                })
                .finally(() => setSecondaryWorking(false));
            }}
          />
        </div>
      )}
    </>
  ) : null;

  return (
    <ProjectSettingsWindow
      projectName={workspaceName}
      projectIcon={<ProjectAvatarBadge {...projectIdentity} color={color} />}
      pages={visibleTabs}
      activePage={activeTab}
      onNavigate={(next) => {
        setActiveTab(next);
        setConfirming(false);
        setSecondaryConfirming(false);
      }}
      onClose={working ? (): void => undefined : onClose}
      dataTestId={testIds?.dialog}
    >
      <SettingsPageColumn>
        <PageHeader
          inset="none"
          headingLevel="h1"
          reserveActions
          title={
            visibleTabs.find((tab) => tab.id === activeTab)?.label ?? 'General'
          }
          actions={
            <div className="flex items-center justify-end gap-3">
              <span className="mr-auto">
                <SettingsSaveStatus
                  state={saving ? 'saving' : justSaved ? 'saved' : 'idle'}
                  idleLabel={null}
                  dataTestId={testIds?.saved ?? 'workspace-settings-saved'}
                />
              </span>
              <Button
                size="compact"
                variant="primary"
                onClick={() => void save()}
                disabled={working || !trimmedName}
                data-testid={testIds?.save}
              >
                Save
              </Button>
            </div>
          }
        />
        <div className="flex flex-1 flex-col gap-6">
          {activeTab === 'details' && (
            <SettingsRowsGroup>
              <SettingsRowsRow
                label="Name"
                htmlFor={nameInputId}
                control={<span className="inline-flex w-52">{nameField}</span>}
              />
              {includeDescription && (
                <SettingsRowsRow
                  label="Description"
                  htmlFor={descriptionInputId}
                >
                  <TextArea
                    id={descriptionInputId}
                    rows={3}
                    value={description}
                    onChange={(event) => {
                      setJustSaved(false);
                      setDescription(event.target.value);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key !== 'Enter' ||
                        !(event.metaKey || event.ctrlKey)
                      )
                        return;
                      event.preventDefault();
                      void save();
                    }}
                    data-testid={testIds?.descriptionInput}
                  />
                </SettingsRowsRow>
              )}
              <SettingsRowsRow
                label="Color"
                control={
                  <ColorSwatchPicker
                    size="compact"
                    value={color}
                    palette={palette}
                    testId={testIds?.colorSwatches}
                    label="Project color"
                    onChange={(swatch) => {
                      setJustSaved(false);
                      colorEditVersionRef.current += 1;
                      colorValueRef.current = swatch;
                      colorDirtyRef.current =
                        swatch !== metadataBaselineRef.current.color ||
                        (colorSavingVersionRef.current !== null &&
                          colorEditVersionRef.current !==
                            colorSavingVersionRef.current);
                      setColor(swatch);
                    }}
                  />
                }
              />
              {modelOptions !== undefined && (
                <SettingsRowsRow
                  label="Default model"
                  description="Used for new chats. You can choose a different model in each chat."
                  control={
                    <span className="inline-flex w-52">
                      <Select
                        aria-label="Default model"
                        value={defaultModelDefinitionId ?? ''}
                        disabled={working || modelsLoading}
                        onValueChange={(value): void => {
                          setDefaultModelDefinitionId(value || null);
                          setJustSaved(false);
                        }}
                        data-testid={testIds?.defaultModel}
                        options={[
                          {
                            value: '',
                            label: modelsLoading
                              ? 'Loading models…'
                              : 'Use account default',
                          },
                          ...(defaultModelDefinitionId !== null &&
                          !modelOptions.some(
                            (option) => option.id === defaultModelDefinitionId,
                          )
                            ? [
                                {
                                  value: defaultModelDefinitionId,
                                  label: 'Saved model unavailable',
                                  disabled: true,
                                },
                              ]
                            : []),
                          ...modelOptions.map((option) => ({
                            value: option.id,
                            label: option.label,
                            disabled: option.disabled,
                          })),
                        ]}
                      />
                    </span>
                  }
                >
                  {modelsError && (
                    <StatusLabel size="xs">{modelsError}</StatusLabel>
                  )}
                </SettingsRowsRow>
              )}
              {initialValues.deletionRetentionDays !== undefined && (
                <SettingsRowsRow
                  label={`Keep deleted ${retentionNoun} for`}
                  htmlFor={retentionInputId}
                  description={`Deleted ${retentionNoun} are kept for ${displayedRetentionDays} days, then removed. Archived ${retentionNoun} are kept until you delete them.`}
                  control={
                    <span className="inline-flex w-24">
                      <TextInput
                        id={retentionInputId}
                        density="settings"
                        type="number"
                        min={MIN_ARCHIVE_RETENTION_DAYS}
                        max={MAX_ARCHIVE_RETENTION_DAYS}
                        trailing="days"
                        aria-label={`Keep deleted ${retentionNoun} for`}
                        aria-invalid={showRetentionError || undefined}
                        aria-describedby={
                          showRetentionError ? retentionErrorId : undefined
                        }
                        value={
                          Number.isNaN(deletionRetentionDays)
                            ? ''
                            : deletionRetentionDays
                        }
                        onChange={(event) => {
                          setJustSaved(false);
                          // An edit clears the error until the next save.
                          setRetentionErrorShown(false);
                          setDeletionRetentionDays(event.target.valueAsNumber);
                        }}
                        onKeyDown={saveOnEnter}
                        data-testid={testIds?.retentionInput}
                      />
                    </span>
                  }
                >
                  {showRetentionError && (
                    <FieldError id={retentionErrorId} announce>
                      Enter a whole number from {MIN_ARCHIVE_RETENTION_DAYS} to{' '}
                      {MAX_ARCHIVE_RETENTION_DAYS}.
                    </FieldError>
                  )}
                </SettingsRowsRow>
              )}
              {removeRows}
            </SettingsRowsGroup>
          )}
          {activeTab === 'claude-md' && (
            // The editor fills the page, so its insets match on every side.
            <div className="flex min-h-48 flex-1 flex-col py-2">
              <InstructionsEditor
                value={content}
                label={
                  typeof claudeMdCopy?.title === 'string'
                    ? claudeMdCopy.title
                    : 'CLAUDE.md'
                }
                onChange={(next) => {
                  setJustSaved(false);
                  setContent(next);
                }}
                spellCheck={false}
                textareaTestId={testIds?.claudeMdTextarea}
                placeholder={
                  claudeMdCopy?.placeholder ??
                  `# ${WORKSPACE_LABEL} instructions\n\nGuidance for agents working in this ${WORKSPACE_LABEL.toLowerCase()}…`
                }
              />
            </div>
          )}
          {activeTab === 'scripts' && (
            <SettingsRowsGroup>
              {scriptPhases.map(({ key, label }) => (
                <SettingsRowsRow
                  key={key}
                  label={label}
                  htmlFor={`${scriptInputIdPrefix}-${key}`}
                  control={
                    <span className="inline-flex w-96 max-w-full">
                      <TextInput
                        id={`${scriptInputIdPrefix}-${key}`}
                        density="settings"
                        mono
                        value={scripts[key] ?? ''}
                        onChange={(event) => {
                          setJustSaved(false);
                          setScripts((previous) => ({
                            ...previous,
                            [key]: event.target.value,
                          }));
                        }}
                        spellCheck={false}
                        onKeyDown={saveOnEnter}
                        data-testid={testIds?.scriptInput?.(key)}
                        placeholder={`${label} command…`}
                      />
                    </span>
                  }
                />
              ))}
              {scriptsAccessory}
            </SettingsRowsGroup>
          )}
          {activeExtraTab &&
            (typeof activeExtraTab.content === 'function'
              ? activeExtraTab.content(currentValues)
              : activeExtraTab.content)}
          {activeTab !== 'details' && removeRows && (
            <SettingsRowsGroup>{removeRows}</SettingsRowsGroup>
          )}
          <ErrorBanner
            errorSource="workspace-settings-dialog"
            className=""
            error={failure?.message}
            details={failure?.details}
            testId={testIds?.error}
          />
        </div>
      </SettingsPageColumn>
    </ProjectSettingsWindow>
  );
}
