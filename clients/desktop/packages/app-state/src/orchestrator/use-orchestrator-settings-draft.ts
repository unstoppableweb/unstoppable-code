'use client';

import { useCallback, useEffect, useState } from 'react';
import type { OrchestratorInstructionsDraft } from '@canopy/protocol/remote-control/shell';
import { normalizeArchiveRetentionDays } from '@canopy/protocol/archive-retention';
import type {
  OrchestratorRetentionSettings,
  OrchestratorSettingsDraftClient,
} from '@canopy/app-core';

const DEFAULT_DAYS = 7;

export interface OrchestratorSettingsDraft<Failure> {
  readonly instructions: string;
  readonly setInstructions: (value: string) => void;
  readonly instructionsLoading: boolean;
  readonly instructionsLoadError: boolean;
  readonly retryInstructions: () => void;
  readonly retentionLoading: boolean;
  readonly retentionLoadError: boolean;
  readonly retryRetention: () => void;
  readonly retentionDays: number;
  readonly setRetentionDays: (value: number) => void;
  readonly autoArchiveEnabled: boolean;
  readonly setAutoArchiveEnabled: (value: boolean) => void;
  readonly autoArchiveDays: number;
  readonly setAutoArchiveDays: (value: number) => void;
  readonly isDirty: boolean;
  readonly saving: boolean;
  readonly saveError: Failure | null;
  readonly save: () => Promise<boolean>;
}

export function useOrchestratorSettingsDraft<Failure>(
  client: OrchestratorSettingsDraftClient,
  failureFor: (error: unknown) => Failure | null,
): OrchestratorSettingsDraft<Failure> {
  const [instructions, setInstructions] = useState('');
  const [savedInstructions, setSavedInstructions] =
    useState<OrchestratorInstructionsDraft | null>(null);
  const [instructionsLoading, setInstructionsLoading] = useState(true);
  const [instructionsLoadError, setInstructionsLoadError] = useState(false);
  const [instructionsLoadAttempt, setInstructionsLoadAttempt] = useState(0);
  const [settings, setSettings] =
    useState<OrchestratorRetentionSettings | null>(null);
  const [retentionLoading, setRetentionLoading] = useState(true);
  const [retentionLoadError, setRetentionLoadError] = useState(false);
  const [retentionRetry, setRetentionRetry] = useState<{
    client: OrchestratorSettingsDraftClient;
    days: boolean;
    idle: boolean;
  } | null>(null);
  const [days, setDays] = useState(DEFAULT_DAYS);
  const [autoArchiveEnabled, setAutoArchiveEnabled] = useState(false);
  const [autoArchiveDays, setAutoArchiveDays] = useState(DEFAULT_DAYS);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<Failure | null>(null);

  const showRetention = useCallback(
    (
      {
        archiveRetentionDays,
        autoArchiveDays: idleDays,
      }: OrchestratorRetentionSettings,
      { days: showDays, idle: showIdle } = { days: true, idle: true },
    ): void => {
      if (showDays)
        setDays(normalizeArchiveRetentionDays(archiveRetentionDays));
      if (!showIdle) return;
      const deletesIdle = typeof idleDays === 'number' && idleDays > 0;
      setAutoArchiveEnabled(deletesIdle);
      setAutoArchiveDays(deletesIdle ? idleDays : DEFAULT_DAYS);
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void client
      .loadInstructions()
      .then((loaded) => {
        if (cancelled) return;
        setInstructions(loaded.content);
        setSavedInstructions(loaded);
        setInstructionsLoadError(false);
        setInstructionsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setInstructionsLoadError(true);
        setInstructionsLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [client, instructionsLoadAttempt]);

  useEffect(() => {
    let cancelled = false;
    void client
      .loadRetention()
      .then((loaded) => {
        if (cancelled) return;
        setSettings(loaded);
        showRetention(
          loaded,
          retentionRetry?.client === client ? retentionRetry : undefined,
        );
        setRetentionLoadError(false);
        setRetentionLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setRetentionLoadError(true);
        setRetentionLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [client, retentionRetry, showRetention]);

  const instructionsDirty =
    !instructionsLoading &&
    !instructionsLoadError &&
    savedInstructions !== null &&
    instructions !== savedInstructions.content;
  const retentionDirty =
    settings !== null &&
    normalizeArchiveRetentionDays(settings.archiveRetentionDays) !== days;
  const nextAutoArchiveDays = autoArchiveEnabled ? autoArchiveDays : null;
  const autoArchiveDirty =
    settings !== null &&
    (settings.autoArchiveDays ?? null) !== nextAutoArchiveDays;
  const isDirty = instructionsDirty || retentionDirty || autoArchiveDirty;
  if (saveError !== null && !isDirty && !saving) setSaveError(null);

  const save = async (): Promise<boolean> => {
    if (saving) return false;
    setSaving(true);
    setSaveError(null);
    let instructionsFailed = false;
    try {
      if (instructionsDirty && savedInstructions) {
        try {
          const revision = await client.saveInstructions({
            content: instructions,
            revision: savedInstructions.revision,
          });
          setSavedInstructions((current) =>
            current === savedInstructions
              ? { content: instructions, revision }
              : current,
          );
        } catch (error) {
          instructionsFailed = true;
          setSaveError(failureFor(error));
        }
      }
      if (retentionDirty || autoArchiveDirty) {
        const now = await client.saveRetention({
          ...(retentionDirty ? { archiveRetentionDays: days } : {}),
          ...(autoArchiveDirty ? { autoArchiveDays: nextAutoArchiveDays } : {}),
        });
        setSettings(now);
        showRetention(now);
      }
      return !instructionsFailed;
    } catch (error) {
      try {
        const now = await client.loadRetention();
        setSettings(now);
        showRetention(now, { days: !retentionDirty, idle: !autoArchiveDirty });
        if (
          (!retentionDirty ||
            normalizeArchiveRetentionDays(now.archiveRetentionDays) === days) &&
          (!autoArchiveDirty ||
            (now.autoArchiveDays ?? null) === nextAutoArchiveDays)
        )
          return !instructionsFailed;
      } catch {
        setRetentionLoadError(true);
      }
      const failure = failureFor(error);
      if (failure && !instructionsFailed) setSaveError(failure);
      return false;
    } finally {
      setSaving(false);
    }
  };
  return {
    instructions,
    setInstructions,
    instructionsLoading,
    instructionsLoadError,
    retryInstructions: (): void => {
      setInstructionsLoading(true);
      setInstructionsLoadAttempt((attempt) => attempt + 1);
    },
    retentionLoading,
    retentionLoadError,
    retryRetention: (): void => {
      setRetentionLoading(true);
      setRetentionRetry({
        client,
        days: !retentionDirty,
        idle: !autoArchiveDirty,
      });
    },
    retentionDays: days,
    setRetentionDays: setDays,
    autoArchiveEnabled,
    setAutoArchiveEnabled,
    autoArchiveDays,
    setAutoArchiveDays,
    isDirty,
    saving,
    saveError,
    save,
  };
}
