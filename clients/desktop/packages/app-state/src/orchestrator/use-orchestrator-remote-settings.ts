'use client';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  OrchestratorInstructionsConflictError,
  type RemoteControlAppAdvisorSettings,
  type RemoteControlAppAdvisorSettingsSavePayload,
  type RemoteControlChatTabPluginSelections,
} from '@canopy/protocol/remote-control/shell';
import {
  clampThinkingLevelToDeclared,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';

export interface LoadedOrchestratorRemoteSettings {
  readonly settings: RemoteControlAppAdvisorSettings;
  readonly signal: AbortSignal;
  readonly save: (
    patch: RemoteControlAppAdvisorSettingsSavePayload,
  ) => Promise<string | undefined>;
}

export interface OrchestratorRemoteSettingsSource {
  readonly onLoad: () => Promise<LoadedOrchestratorRemoteSettings | null>;
}
interface RemoteSettingsState {
  readonly settings: RemoteControlAppAdvisorSettings | null;
  readonly setSettings: Dispatch<
    SetStateAction<RemoteControlAppAdvisorSettings | null>
  >;
  readonly retentionDays: number;
  readonly setRetentionDays: Dispatch<SetStateAction<number>>;
  readonly autoArchiveEnabled: boolean;
  readonly setAutoArchiveEnabled: Dispatch<SetStateAction<boolean>>;
  readonly autoArchiveDays: number;
  readonly setAutoArchiveDays: Dispatch<SetStateAction<number>>;
  readonly loadingError: boolean;
  readonly reload: () => void;
  readonly reloading: boolean;
  readonly saveError: string | null;
  readonly saving: boolean;
  readonly isDirty: boolean;
  readonly handleSave: () => Promise<boolean>;
  readonly handleModelChange: (model: string) => void;
  readonly handlePluginChange: (
    selections: RemoteControlChatTabPluginSelections,
  ) => void;
  readonly handleProjectAgentAccessChange: (
    access: NonNullable<RemoteControlAppAdvisorSettings['projectAgentAccess']>,
  ) => void;
  readonly handleThinkingChange: (
    thinkingLevel: RemoteControlAppAdvisorSettings['thinkingLevel'],
  ) => void;
  readonly selectedModel:
    | RemoteControlAppAdvisorSettings['availableModels'][number]
    | undefined;
  readonly supportedThinkingLevels: readonly ThinkingLevel[];
}
const DEFAULT_RETENTION_DAYS = 7;
const MAX_RETENTION_DAYS = 36_500;
type SavedValues = Pick<
  RemoteControlAppAdvisorSettings,
  | 'model'
  | 'modelFallback'
  | 'thinkingLevel'
  | 'pluginSelections'
  | 'projectAgentAccess'
  | 'archiveRetentionDays'
  | 'autoArchiveDays'
>;

interface SavedSettings {
  readonly values: SavedValues;
  readonly unsure: RemoteControlAppAdvisorSettingsSavePayload;
}

function selectionsKey(value: unknown): string {
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return `[${items.map(selectionsKey).sort().join()}]`;
  }
  if (typeof value !== 'object' || value === null) return String(value);
  return `{${Object.entries(value)
    .map(([name, part]: [string, unknown]) => [name, selectionsKey(part)])
    .filter(([, part]) => part !== '[]' && part !== 'undefined')
    .map((pair) => pair.join(':'))
    .sort()
    .join()}}`;
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function changedSettings(
  draft: SavedValues,
  { values: saved, unsure }: SavedSettings,
): RemoteControlAppAdvisorSettingsSavePayload {
  const modelChanged =
    unsure.model !== undefined ||
    draft.model !== saved.model ||
    (saved.modelFallback !== undefined && draft.modelFallback === undefined);
  const thinkingChanged =
    modelChanged ||
    unsure.thinkingLevel !== undefined ||
    draft.thinkingLevel !== saved.thinkingLevel;
  const { projectAgentAccess } = draft;
  return {
    ...(modelChanged ? { model: draft.model } : {}),
    ...(thinkingChanged ? { thinkingLevel: draft.thinkingLevel } : {}),
    ...(unsure.pluginSelections === undefined &&
    selectionsKey(draft.pluginSelections) ===
      selectionsKey(saved.pluginSelections)
      ? {}
      : { pluginSelections: draft.pluginSelections }),
    ...(projectAgentAccess === undefined ||
    (unsure.projectAgentAccess === undefined &&
      sameValue(projectAgentAccess, saved.projectAgentAccess))
      ? {}
      : { projectAgentAccess }),
    ...(unsure.archiveRetentionDays === undefined &&
    retentionDraft(saved.archiveRetentionDays) === draft.archiveRetentionDays
      ? {}
      : { archiveRetentionDays: draft.archiveRetentionDays }),
    ...(unsure.autoArchiveDays === undefined &&
    saved.autoArchiveDays === draft.autoArchiveDays
      ? {}
      : { autoArchiveDays: draft.autoArchiveDays }),
  };
}

class InstructionsUnsupportedError extends Error {}

function changedNames(
  patch: RemoteControlAppAdvisorSettingsSavePayload,
): string {
  const names = [
    ...(patch.model === undefined && patch.thinkingLevel === undefined
      ? []
      : ['the model']),
    ...(patch.pluginSelections === undefined ? [] : ['the plugins']),
    ...(patch.projectAgentAccess === undefined ? [] : ['the access setting']),
    ...(patch.archiveRetentionDays === undefined &&
    patch.autoArchiveDays === undefined
      ? []
      : ['the chat cleanup settings']),
  ];
  const last = names[names.length - 1] ?? 'settings';
  return names.length < 2
    ? last
    : `${names.slice(0, -1).join(', ')} and ${last}`;
}

function retentionDraft(value: number | null): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_RETENTION_DAYS
    ? value
    : DEFAULT_RETENTION_DAYS;
}
export function useOrchestratorRemoteSettings(
  { onLoad }: OrchestratorRemoteSettingsSource,
  errorCopy: (error: unknown, action: string) => string,
): RemoteSettingsState {
  const [binding, setBinding] =
    useState<LoadedOrchestratorRemoteSettings | null>(null);
  const [settings, setSettings] =
    useState<RemoteControlAppAdvisorSettings | null>(null);
  const [savedInstructions, setSavedInstructions] = useState<{
    content: string;
    revision: string | undefined;
  } | null>(null);
  const [retentionDays, setRetentionDays] = useState(DEFAULT_RETENTION_DAYS);
  const [autoArchiveEnabled, setAutoArchiveEnabled] = useState(false);
  const [autoArchiveDays, setAutoArchiveDays] = useState(
    DEFAULT_RETENTION_DAYS,
  );
  const [loadingError, setLoadingError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [reloading, setReloading] = useState(false);
  const reload = useCallback((): void => {
    setReloading(true);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SavedSettings | null>(null);

  const showCleanup = useCallback(
    ({
      archiveRetentionDays,
      autoArchiveDays: idleDays,
    }: Pick<SavedValues, 'archiveRetentionDays' | 'autoArchiveDays'>): void => {
      const deletesIdle = typeof idleDays === 'number' && idleDays > 0;
      setRetentionDays(retentionDraft(archiveRetentionDays));
      setAutoArchiveEnabled(deletesIdle);
      setAutoArchiveDays(deletesIdle ? idleDays : DEFAULT_RETENTION_DAYS);
    },
    [],
  );

  useEffect(() => {
    if (binding) return;
    let cancelled = false;
    void onLoad()
      .then((loadedBinding) => {
        if (cancelled) return;
        setReloading(false);
        if (!loadedBinding || loadedBinding.signal.aborted) {
          setLoadingError(true);
          return;
        }
        const { settings: loaded } = loadedBinding;
        setLoadingError(false);
        setBinding(loadedBinding);
        setSettings(loaded);
        setSaved({ values: loaded, unsure: {} });
        setSavedInstructions({
          content: loaded.instructions,
          revision: loaded.instructionsRevision,
        });
        showCleanup(loaded);
      })
      .catch(() => {
        if (cancelled) return;
        setReloading(false);
        setLoadingError(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [binding, onLoad, loadAttempt, showCleanup]);

  const selectedModel = useMemo(
    () =>
      settings?.availableModels.find((model) => model.id === settings.model),
    [settings],
  );
  const supportedThinkingLevels =
    selectedModel?.supportedThinkingLevels ??
    (['off', 'medium', 'high', 'xhigh'] as const);
  const instructionsDirty =
    settings !== null && settings.instructions !== savedInstructions?.content;
  const draft: SavedValues | null = settings && {
    ...settings,
    archiveRetentionDays: retentionDays,
    autoArchiveDays: autoArchiveEnabled ? autoArchiveDays : null,
  };
  const patch =
    draft === null || saved === null ? {} : changedSettings(draft, saved);
  const othersDirty = Object.keys(patch).length > 0;
  const isDirty = instructionsDirty || othersDirty;

  if (saveError !== null && !isDirty && !saving) setSaveError(null);

  const saveErrorCopy = (error: unknown, action: string): string => {
    if (binding?.signal.aborted)
      return "Couldn't finish saving to the original computer. Copy your draft, then reopen settings.";
    if (error instanceof InstructionsUnsupportedError)
      return "Couldn't save instructions. Update the connected computer.";
    if (error instanceof OrchestratorInstructionsConflictError) {
      const { title, description } = OrchestratorInstructionsConflictError.copy;
      return `${title} ${description}`;
    }
    return errorCopy(error, action);
  };

  const handleModelChange = (model: string): void => {
    if (!settings) return;
    const option = settings.availableModels.find(
      (candidate) => candidate.id === model,
    );
    const levels = option?.supportedThinkingLevels ?? supportedThinkingLevels;
    const thinkingLevel =
      levels.length > 0
        ? clampThinkingLevelToDeclared(settings.thinkingLevel, levels)
        : settings.thinkingLevel;
    setSettings(
      (current) =>
        current && {
          ...current,
          modelFallback: undefined,
          model,
          thinkingLevel,
        },
    );
  };

  const handleThinkingChange: RemoteSettingsState['handleThinkingChange'] = (
    thinkingLevel,
  ) => setSettings((current) => current && { ...current, thinkingLevel });

  const handlePluginChange: RemoteSettingsState['handlePluginChange'] = (
    pluginSelections,
  ) => setSettings((current) => current && { ...current, pluginSelections });

  const handleProjectAgentAccessChange: RemoteSettingsState['handleProjectAgentAccessChange'] =
    (projectAgentAccess) =>
      setSettings((current) => current && { ...current, projectAgentAccess });

  const readUnsaved = async (
    loaded: LoadedOrchestratorRemoteSettings,
    sent: SavedValues,
  ): Promise<RemoteControlAppAdvisorSettingsSavePayload> => {
    setSaved((current) => current && { ...current, unsure: patch });
    if (loaded.signal.aborted) return patch;
    const latest = await onLoad();
    if (!latest || latest.signal.aborted || loaded.signal.aborted) return patch;
    const { settings: now } = latest;
    const sentModel = patch.model !== undefined;
    const kept: SavedValues = {
      model: sentModel ? sent.model : now.model,
      modelFallback: sentModel ? sent.modelFallback : now.modelFallback,
      thinkingLevel:
        patch.thinkingLevel === undefined
          ? now.thinkingLevel
          : sent.thinkingLevel,
      pluginSelections:
        patch.pluginSelections === undefined
          ? now.pluginSelections
          : sent.pluginSelections,
      projectAgentAccess:
        patch.projectAgentAccess === undefined
          ? now.projectAgentAccess
          : sent.projectAgentAccess,
      archiveRetentionDays:
        patch.archiveRetentionDays === undefined
          ? retentionDraft(now.archiveRetentionDays)
          : sent.archiveRetentionDays,
      autoArchiveDays:
        patch.autoArchiveDays === undefined
          ? now.autoArchiveDays
          : sent.autoArchiveDays,
    };
    const actual = { values: now, unsure: {} };
    setSaved(actual);
    setSettings((current) => current && { ...current, ...kept });
    showCleanup(kept);
    return changedSettings(kept, actual);
  };

  const saveInstructions = async (
    loaded: LoadedOrchestratorRemoteSettings,
    content: string,
  ): Promise<void> => {
    const draftRevision = savedInstructions?.revision;
    if (!draftRevision) throw new InstructionsUnsupportedError();
    const revision = await loaded.save({
      instructions: { content, revision: draftRevision },
    });
    if (!revision) throw new Error('The settings were not saved.');
    setSavedInstructions((current) =>
      current === savedInstructions ? { content, revision } : current,
    );
  };

  const handleSave = async (): Promise<boolean> => {
    if (!settings || !draft || !binding || saving || !isDirty) return false;
    setSaving(true);
    setSaveError(null);
    const failures: string[] = [];
    let othersSaved = false;
    try {
      if (othersDirty) {
        try {
          await binding.save(patch);
          setSaved({ values: draft, unsure: {} });
          othersSaved = true;
        } catch (error) {
          const unsaved = await readUnsaved(binding, draft).catch(
            (readError: unknown) => {
              failures.push(
                saveErrorCopy(readError, 'check which settings were saved'),
              );
              return patch;
            },
          );
          const left = Object.keys(unsaved).length;
          othersSaved = left < Object.keys(patch).length;
          if (left > 0)
            failures.push(
              saveErrorCopy(error, `save ${changedNames(unsaved)}`),
            );
        }
      }
      if (
        instructionsDirty &&
        (failures.length === 0 || !binding.signal.aborted)
      ) {
        try {
          await saveInstructions(binding, settings.instructions);
        } catch (error) {
          failures.push(saveErrorCopy(error, 'save the instructions'));
        }
      }
      if (failures.length === 0) return true;
      if (othersSaved && !binding.signal.aborted)
        failures.push('Your other changes were saved.');
      setSaveError([...new Set(failures)].join(' '));
      return false;
    } finally {
      setSaving(false);
    }
  };

  return {
    settings,
    setSettings,
    retentionDays,
    setRetentionDays,
    autoArchiveEnabled,
    setAutoArchiveEnabled,
    autoArchiveDays,
    setAutoArchiveDays,
    loadingError,
    reload,
    reloading,
    saveError,
    saving,
    isDirty,
    handleSave,
    handleModelChange,
    handlePluginChange,
    handleProjectAgentAccessChange,
    handleThinkingChange,
    selectedModel,
    supportedThinkingLevels,
  };
}
