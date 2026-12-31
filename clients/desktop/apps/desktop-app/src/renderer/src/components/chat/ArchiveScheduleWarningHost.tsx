import { useEffect, type JSX } from 'react';
import { ArchiveScheduleConfirmDialog } from '@canopy/ui-shared/components';
import {
  dismissArchiveScheduleWarning,
  useArchiveScheduleWarning,
} from '@/lib/archive-schedule-warning';
import { openAffectedWorkflow } from '@/lib/open-affected-workflow';

export function ArchiveScheduleWarningHost(): JSX.Element | null {
  const pending = useArchiveScheduleWarning((state) => state.pending);
  // A warning shown in a popped-out panel goes when that window closes, so
  // the next queued one shows.
  const ownerWindow = pending?.ownerDocument?.defaultView ?? null;
  const pendingId = pending?.id;
  useEffect(() => {
    if (ownerWindow === null || pendingId === undefined) return undefined;
    const dismissIfShown = (): void => {
      if (useArchiveScheduleWarning.getState().pending?.id === pendingId)
        dismissArchiveScheduleWarning();
    };
    ownerWindow.addEventListener('pagehide', dismissIfShown);
    // Not every pop-out teardown fires `pagehide`: notice it closing too.
    const closedCheck = window.setInterval(() => {
      if (ownerWindow.closed) dismissIfShown();
    }, 1000);
    return (): void => {
      ownerWindow.removeEventListener('pagehide', dismissIfShown);
      window.clearInterval(closedCheck);
    };
  }, [ownerWindow, pendingId]);
  if (!pending) return null;
  const dismiss = dismissArchiveScheduleWarning;
  return (
    <ArchiveScheduleConfirmDialog
      key={pending.id}
      schedules={pending.schedules}
      scope={pending.scope}
      action={pending.action}
      {...(pending.ownerDocument
        ? { ownerDocument: pending.ownerDocument }
        : {})}
      onCancel={dismiss}
      onConfirm={() => {
        dismiss();
        pending.continueArchive();
      }}
      onOpenWorkflow={(schedule) => {
        dismiss();
        openAffectedWorkflow(schedule);
      }}
    />
  );
}
