'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import type {
  LocalMemoryNotify,
  LocalMemorySyncClient,
  LocalMemorySyncScopeState,
  LocalMemorySyncSettingsPatch,
  LocalMemorySyncState,
} from '@canopy/app-core/local-memory';
import { recordedErrorOf } from '@canopy/ui-shared';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  Button,
  ConfirmDialog,
  ErrorBanner,
  Notice,
  NoticeButton,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsSubRow,
  SettingsRowsValue,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  memorySyncFailureText,
  memorySyncStatusLine,
} from './memory-sync-copy';
import {
  MemorySyncMergeReview,
  useMemorySyncState,
  type MemorySyncReviewUiState,
} from './MemorySyncPanelParts';

export type { MemorySyncReviewUiState };

export interface MemorySyncSettingsUiState {
  readonly available: boolean;
  readonly signedIn: boolean;
  readonly enabled: boolean;
  readonly userScope: 'sync' | 'device_only' | null;
  readonly cloudConsolidation: 'allowed' | 'disallowed' | null;
  readonly scopeState: LocalMemorySyncScopeState | null;
  readonly needsReview: boolean;
  readonly conflicts: number;
  readonly waitingToSend: number;
  readonly keptOnDevice: number;
  readonly restoreBeforeMergeAvailable: boolean;
  readonly saving: boolean;
  readonly failure: string | null;
  readonly review: MemorySyncReviewUiState | null;
  readonly confirming: 'delete' | 'restore' | null;
}

export type MemorySyncSettingsPlacement = 'section' | 'rows' | 'manage';

export interface MemorySyncSettingsProps {
  readonly sync: LocalMemorySyncClient;
  readonly notify: LocalMemoryNotify;
  readonly onUiStateChange?: (state: MemorySyncSettingsUiState | null) => void;
  readonly placement?: MemorySyncSettingsPlacement;
}

function memorySyncNeedsReview(state: LocalMemorySyncState): boolean {
  const user = state.user;
  return (
    state.settings?.enabled === true &&
    state.settings.userScope === 'sync' &&
    (user?.state === 'needs_first_enable' ||
      user?.state === 'merging' ||
      user?.state === 'deleted_in_cloud')
  );
}

function memorySyncSettingsUiState(
  state: LocalMemorySyncState | null,
  saving: keyof LocalMemorySyncSettingsPatch | null,
  failure: string | null,
  review: MemorySyncReviewUiState | null,
  confirming: 'delete' | 'restore' | null,
): MemorySyncSettingsUiState | null {
  if (state === null) return null;
  const settings = state.settings;
  const user = state.user;
  return {
    available:
      state.availability === 'available' || state.availability === 'signed_out',
    signedIn: state.availability !== 'signed_out',
    enabled: settings?.enabled === true,
    userScope: settings?.userScope ?? null,
    cloudConsolidation:
      settings?.serverConsolidationAvailable === true
        ? settings.serverConsolidation
        : null,
    scopeState: user?.state ?? null,
    needsReview: memorySyncNeedsReview(state),
    conflicts: user?.conflicts.length ?? 0,
    waitingToSend: user?.waitingToSend ?? 0,
    keptOnDevice: user?.keptOnDevice ?? 0,
    restoreBeforeMergeAvailable: user?.preMergeRevision != null,
    saving: saving !== null,
    failure,
    review,
    confirming,
  };
}

export function MemorySyncSettings({
  sync,
  notify,
  onUiStateChange,
  placement = 'section',
}: MemorySyncSettingsProps): JSX.Element | null {
  const state = useMemorySyncState(sync);
  const [saving, setSaving] = useState<
    keyof LocalMemorySyncSettingsPatch | null
  >(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [review, setReview] = useState<MemorySyncReviewUiState | null>(null);
  const [confirming, setConfirming] = useState<'delete' | 'restore' | null>(
    null,
  );
  const [confirmFor, setConfirmFor] = useState<{
    readonly accountId: string | null;
    readonly preMergeRevision: number | null;
  }>({ accountId: null, preMergeRevision: null });
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmRecorded, setConfirmRecorded] = useState(false);
  const [override, setOverride] = useState<LocalMemorySyncState | null>(null);
  useEffect(() => {
    setOverride(null);
  }, [state]);
  const current = override ?? state;
  const error = failure === null ? null : memorySyncFailureText(failure);
  const closeReview = useCallback((): void => {
    setReviewing(false);
    setReview(null);
  }, []);
  const uiState = useMemo(
    () =>
      memorySyncSettingsUiState(current, saving, failure, review, confirming),
    [current, saving, failure, review, confirming],
  );
  useEffect(() => {
    onUiStateChange?.(uiState);
  }, [uiState, onUiStateChange]);
  useEffect(
    () => (): void => {
      onUiStateChange?.(null);
    },
    [onUiStateChange],
  );
  if (current === null) return null;
  if (current.availability === 'not_offered') return null;

  const signedOut = current.availability === 'signed_out';
  const settings = current.settings;
  const enabled = settings?.enabled === true;
  const user = current.user;
  const status = memorySyncStatusLine(current);

  const change = async (
    key: keyof LocalMemorySyncSettingsPatch,
    patch: LocalMemorySyncSettingsPatch,
  ): Promise<void> => {
    setSaving(key);
    setFailure(null);
    try {
      const result = await sync.updateSettings(
        patch,
        current.accountId ?? null,
      );
      setOverride(result.state);
      if (!result.ok) setFailure(result.code);
    } catch {
      setFailure('offline');
    } finally {
      setSaving(null);
    }
  };

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setConfirmError(null);
    setConfirmRecorded(false);
    try {
      const result =
        confirming === 'delete'
          ? await sync.deleteFromCloud(confirmFor.accountId)
          : confirmFor.preMergeRevision !== null
            ? await sync.restore(
                confirmFor.preMergeRevision,
                confirmFor.accountId,
              )
            : null;
      if (result === null) return;
      setOverride(result.state);
      if (!result.ok) {
        setConfirmError(memorySyncFailureText(result.code));
        return;
      }
      notify({
        message:
          confirming === 'delete'
            ? 'Memories deleted from the cloud. Sync is off.'
            : 'Restored your memories from before the merge.',
      });
      setConfirming(null);
    } catch (error) {
      setConfirmError(memorySyncFailureText('offline'));
      setConfirmRecorded(recordedErrorOf(error) !== undefined);
    } finally {
      setBusy(false);
    }
  };

  const openConfirm = (kind: 'delete' | 'restore'): void => {
    setConfirmError(null);
    setConfirmFor({
      accountId: current.accountId ?? null,
      preMergeRevision: user?.preMergeRevision ?? null,
    });
    setConfirming(kind);
  };

  const needsMerge = memorySyncNeedsReview(current);

  const mergeNotice = needsMerge ? (
    <Notice
      intent="attention"
      title="This computer's memories aren't synced yet"
      shape={placement === 'rows' ? 'default' : 'settings'}
      role="none"
      actions={
        <NoticeButton
          variant="primary"
          onClick={() => setReviewing(true)}
          data-testid="memory-sync-review-merge"
        >
          Review merge
        </NoticeButton>
      }
      data-testid="memory-sync-merge-notice"
    >
      See how they merge with your other computers' memories before anything is
      sent.
    </Notice>
  ) : null;

  const enabledSwitch = signedOut ? undefined : (
    <ToggleSwitch
      id="memory-sync-enabled"
      label="Sync across computers"
      checked={enabled}
      busy={saving === 'enabled'}
      disabled={settings === null || saving !== null}
      onChange={(next) => void change('enabled', { enabled: next })}
      dataTestId="memory-sync-enabled-toggle"
    />
  );
  const enabledDescription = signedOut
    ? 'Log in to sync your memories across your computers.'
    : 'Turning sync off keeps your memories in the cloud and on each computer.';

  const userScopeSwitch =
    settings === null ? null : (
      <ToggleSwitch
        id="memory-sync-user-scope"
        label="Memories for every project"
        checked={settings.userScope === 'sync'}
        busy={saving === 'userScope'}
        disabled={saving !== null}
        onChange={(next) =>
          void change('userScope', {
            userScope: next ? 'sync' : 'device_only',
          })
        }
        dataTestId="memory-sync-user-toggle"
      />
    );
  const consolidationSwitch =
    settings === null ? null : (
      <ToggleSwitch
        id="memory-sync-cloud-consolidation"
        label="Consolidate in the cloud"
        checked={settings.serverConsolidation === 'allowed'}
        busy={saving === 'serverConsolidation'}
        disabled={saving !== null}
        onChange={(next) =>
          void change('serverConsolidation', {
            serverConsolidation: next ? 'allowed' : 'disallowed',
          })
        }
        dataTestId="memory-sync-cloud-consolidation-toggle"
      />
    );

  const errorBanner =
    error !== null ? (
      <ErrorBanner errorSource="memory-sync-settings" error={error} />
    ) : null;

  const reviewDialog = reviewing ? (
    <MemorySyncMergeReview
      sync={sync}
      notify={notify}
      onClose={closeReview}
      onStateChange={setReview}
    />
  ) : null;

  const confirmDialog =
    confirming !== null ? (
      <ConfirmDialog
        title={
          confirming === 'delete'
            ? 'Delete your memories from the cloud?'
            : 'Restore memories from before the merge?'
        }
        message={
          confirming === 'delete'
            ? 'Your memories and their history are removed from the cloud for every computer, and sync turns off. Each computer keeps its own copy.'
            : 'Your memories go back to how they were before this computer joined, on every computer. The merged version stays in history.'
        }
        confirmLabel={
          confirming === 'delete' ? 'Delete from the cloud' : 'Restore memories'
        }
        busyLabel={confirming === 'delete' ? 'Deleting…' : 'Restoring…'}
        busy={busy}
        destructive={confirming === 'delete'}
        errorMessage={confirmError}
        {...(confirmRecorded
          ? { errorRecordingDisabled: true as const }
          : { errorSource: 'memory-sync-confirm' })}
        onConfirm={() => void confirm()}
        onCancel={() => setConfirming(null)}
        dataTestId="memory-sync-confirm-dialog"
        confirmTestId="memory-sync-confirm"
      />
    ) : null;

  const statusRow =
    enabled && status !== null && !needsMerge ? (
      <SettingsRowsRow
        label="Status"
        fact
        control={
          <SettingsRowsValue dataTestId="memory-sync-settings-status">
            {status.text}
            {current.deviceLabel !== null && (
              <>
                {' · '}
                <span className={REPLAY_MASK_CLASS}>{current.deviceLabel}</span>
              </>
            )}
          </SettingsRowsValue>
        }
      />
    ) : null;
  const restoreRow =
    user?.preMergeRevision != null ? (
      <SettingsRowsRow
        label="Before the merge"
        description="Bring back your memories as they were before this computer's were merged in."
        control={
          <Button
            variant="secondary"
            size="compact"
            onClick={() => openConfirm('restore')}
            data-testid="memory-sync-restore-premerge"
          >
            Restore…
          </Button>
        }
      />
    ) : null;
  const deleteRow =
    !signedOut && settings !== null ? (
      <SettingsRowsRow
        label="Delete from the cloud"
        description="Removes your memories from the cloud for every computer and turns sync off. Each computer keeps its own copy."
        control={
          <Button
            variant="ghost-destructive"
            size="compact"
            onClick={() => openConfirm('delete')}
            data-testid="memory-sync-delete-cloud"
          >
            Delete…
          </Button>
        }
      />
    ) : null;

  if (placement === 'rows') {
    return (
      <>
        <SettingsRowsRow
          label="Sync across computers"
          htmlFor="memory-sync-enabled"
          description={enabledDescription}
          dataTestId="memory-sync-settings"
          control={enabledSwitch}
        >
          {mergeNotice}
          {errorBanner}
          {reviewDialog}
        </SettingsRowsRow>
        {enabled && userScopeSwitch !== null && (
          <SettingsRowsRow
            label="Memories for every project"
            htmlFor="memory-sync-user-scope"
            description="Project memories stay on each computer."
            control={userScopeSwitch}
          />
        )}
        {enabled &&
          settings?.serverConsolidationAvailable === true &&
          consolidationSwitch !== null && (
            <SettingsRowsRow
              label="Consolidate in the cloud"
              htmlFor="memory-sync-cloud-consolidation"
              description="When none of your computers is on, the cloud consolidates new memories for you."
              control={consolidationSwitch}
            />
          )}
      </>
    );
  }

  if (placement === 'manage') {
    if (statusRow === null && restoreRow === null && deleteRow === null) {
      return mergeNotice === null ? null : (
        <SettingsRowsSection title="Sync" dataTestId="memory-sync-manage">
          {mergeNotice}
          {reviewDialog}
        </SettingsRowsSection>
      );
    }
    return (
      <SettingsRowsSection title="Sync" dataTestId="memory-sync-manage">
        {mergeNotice}
        <SettingsRowsGroup>
          {statusRow}
          {restoreRow}
          {deleteRow}
        </SettingsRowsGroup>
        {errorBanner}
        {reviewDialog}
        {confirmDialog}
      </SettingsRowsSection>
    );
  }

  return (
    <SettingsRowsSection
      title="Sync"
      description="Keep the same memories on every computer you log in to. Your memories stay on this computer too."
      dataTestId="memory-sync-settings"
    >
      {mergeNotice}
      <SettingsRowsGroup>
        <SettingsRowsRow
          label="Sync across computers"
          htmlFor="memory-sync-enabled"
          description={enabledDescription}
          control={enabledSwitch}
        >
          {enabled && settings !== null && (
            <>
              <SettingsRowsSubRow
                label="Memories for every project"
                htmlFor="memory-sync-user-scope"
                description="Project memories stay on each computer."
                control={userScopeSwitch}
              />
              {settings.serverConsolidationAvailable && (
                <SettingsRowsSubRow
                  label="Consolidate in the cloud"
                  htmlFor="memory-sync-cloud-consolidation"
                  description="When none of your computers is on, the cloud consolidates new memories for you."
                  control={consolidationSwitch}
                />
              )}
            </>
          )}
        </SettingsRowsRow>
        {statusRow}
        {restoreRow}
        {deleteRow}
      </SettingsRowsGroup>
      {errorBanner}
      {reviewDialog}
      {confirmDialog}
    </SettingsRowsSection>
  );
}
