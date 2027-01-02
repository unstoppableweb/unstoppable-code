import {
  makeArchiveSchedulesYours,
  useRemovalArchiveImpact,
} from '@/lib/archive-schedule-warning';
import { openAffectedWorkflow } from '@/lib/open-affected-workflow';
import { useEffect, useRef, useState, type JSX } from 'react';
import {
  listArchiveScheduleImpactInBatches,
  makeArchiveSchedulesYoursThenRecheck,
  type ArchiveScheduleImpact,
} from '@canopy/protocol/automations';
import {
  ConfirmDialog,
  ArchiveScheduleWarning,
  archiveMakeYoursProblemMessage,
  workEntryRowTestId,
  type WorkEntryRowPinnedSurface,
} from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  getWorkEntryRemovalLabels,
  type WorkEntryRemovalMode,
} from '@canopy/ui-app/sidebar';

export interface WorkEntryRemovalConfirmDialogProps {
  readonly projectId: string;
  readonly entryId: string;
  readonly mode: WorkEntryRemovalMode;
  readonly entryTitle: string;
  readonly retentionDays: number;
  readonly rowTestId: string;
  readonly pinnedSurface?: WorkEntryRowPinnedSurface;
  readonly busy: boolean;
  readonly blockedReason?: string;
  readonly confirmDisabled?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function WorkEntryRemovalConfirmDialog({
  projectId,
  entryId,
  mode,
  entryTitle,
  retentionDays,
  rowTestId,
  pinnedSurface,
  busy,
  blockedReason,
  confirmDisabled = false,
  onCancel,
  onConfirm,
}: WorkEntryRemovalConfirmDialogProps): JSX.Element {
  const impact = useRemovalArchiveImpact(projectId, entryId);
  const mounted = useRef(true);
  const confirmRef = useRef(onConfirm);
  useEffect(() => {
    confirmRef.current = onConfirm;
  });
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const [madeYours, setMadeYours] = useState<{
    readonly schedules?: readonly ArchiveScheduleImpact[];
    readonly count: number;
    readonly taken: readonly string[];
    readonly busy: boolean;
    readonly error?: string;
  }>({ count: 0, taken: [], busy: false });
  const schedules = madeYours.schedules ?? impact.schedules;
  const affected = schedules.length > 0;
  const labels = getWorkEntryRemovalLabels(mode, retentionDays);
  const verb = mode === 'archive' ? 'archive' : 'delete';
  const offerMakeYours =
    blockedReason === undefined &&
    schedules.some((schedule) => schedule.takeover !== undefined);
  const archivesToo = schedules.every(
    (schedule) => schedule.takeover !== undefined,
  );
  const makeYours = async (): Promise<void> => {
    const target = { projectId, worktreeId: entryId };
    setMadeYours((current) => ({ ...current, busy: true, error: undefined }));
    const outcome = await makeArchiveSchedulesYoursThenRecheck(
      schedules,
      target,
      () =>
        listArchiveScheduleImpactInBatches(
          (batch) => window.api.automations.listArchiveImpact(batch),
          target,
          { complete: true },
        ),
      makeArchiveSchedulesYours,
      madeYours.taken,
    );
    if (!mounted.current) return;
    if (outcome.archive) {
      setMadeYours((current) => ({ ...current, schedules: [], busy: false }));
      confirmRef.current();
      return;
    }
    setMadeYours((current) => ({
      schedules: outcome.schedules,
      count: current.count + outcome.madeYours,
      taken: outcome.taken,
      busy: false,
      ...(outcome.problem === undefined
        ? {}
        : { error: archiveMakeYoursProblemMessage(outcome.problem) }),
    }));
  };
  const anyway = mode === 'archive' ? 'Archive anyway' : 'Delete anyway';
  const removalTestId = workEntryRowTestId(
    rowTestId,
    '-confirm-delete',
    pinnedSurface,
  );
  return (
    <ConfirmDialog
      title={
        <>
          {mode === 'archive' ? 'Archive' : 'Delete'} “
          <span className={POSTHOG_REPLAY_MASK_CLASS}>{entryTitle}</span>”?
        </>
      }
      message={labels.dialogBody}
      confirmLabel={
        offerMakeYours
          ? archivesToo
            ? `Make yours and ${verb}`
            : 'Make yours'
          : affected
            ? anyway
            : labels.dialogConfirmLabel
      }
      focusCancel={affected}
      busyLabel={
        madeYours.busy
          ? 'Making yours…'
          : mode === 'archive'
            ? 'Archiving…'
            : 'Deleting…'
      }
      busy={busy || madeYours.busy}
      secondaryAction={
        offerMakeYours
          ? {
              label: anyway,
              onSelect: onConfirm,
              disabled: confirmDisabled || impact.checking,
              testId: removalTestId,
            }
          : undefined
      }
      destructive={labels.dialogDestructive}
      confirmDisabled={
        confirmDisabled || blockedReason !== undefined || impact.checking
      }
      onConfirm={offerMakeYours ? () => void makeYours() : onConfirm}
      onCancel={onCancel}
      errorMessage={blockedReason ?? madeYours.error}
      errorRecordingDisabled
      dataTestId={`${rowTestId}-delete-dialog`}
      confirmTestId={
        offerMakeYours ? 'archive-schedule-warning-make-yours' : removalTestId
      }
    >
      {affected && (
        <ArchiveScheduleWarning
          schedules={schedules}
          scope="task"
          action={mode}
          makeYours={offerMakeYours}
          busy={madeYours.busy}
          madeYoursCount={madeYours.count}
          onOpenWorkflow={(schedule) => {
            onCancel();
            openAffectedWorkflow(schedule);
          }}
        />
      )}
    </ConfirmDialog>
  );
}
