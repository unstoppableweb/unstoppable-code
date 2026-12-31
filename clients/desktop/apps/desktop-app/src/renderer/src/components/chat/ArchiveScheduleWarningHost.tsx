import { useEffect, useState, type JSX } from 'react';
import {
  ArchiveScheduleConfirmDialog,
  archiveMakeYoursProblemMessage,
} from '@canopy/ui-shared/components';
import {
  dismissArchiveScheduleWarning,
  makePendingArchiveYours,
  useArchiveScheduleWarning,
} from '@/lib/archive-schedule-warning';
import { openAffectedWorkflow } from '@/lib/open-affected-workflow';

export function ArchiveScheduleWarningHost(): JSX.Element | null {
  const pending = useArchiveScheduleWarning((state) => state.pending);
  const [makeYours, setMakeYours] = useState<{
    readonly id: number;
    readonly busy: boolean;
    readonly error: string | null;
  } | null>(null);
  const ownerWindow = pending?.ownerDocument?.defaultView ?? null;
  const pendingId = pending?.id;
  useEffect(() => {
    if (ownerWindow === null || pendingId === undefined) return undefined;
    const dismissIfShown = (): void => {
      if (useArchiveScheduleWarning.getState().pending?.id === pendingId)
        dismissArchiveScheduleWarning();
    };
    ownerWindow.addEventListener('pagehide', dismissIfShown);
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
  const current = makeYours?.id === pending.id ? makeYours : null;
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
      onMakeYours={() => {
        setMakeYours({ id: pending.id, busy: true, error: null });
        void makePendingArchiveYours(pending).then((problem) =>
          setMakeYours((current) =>
            current?.id === pending.id
              ? {
                  id: pending.id,
                  busy: false,
                  error:
                    problem === null
                      ? null
                      : archiveMakeYoursProblemMessage(problem),
                }
              : current,
          ),
        );
      }}
      madeYoursCount={pending.madeYours ?? 0}
      makingYours={current?.busy === true}
      makeYoursError={current?.error ?? null}
      onOpenWorkflow={(schedule) => {
        dismiss();
        openAffectedWorkflow(schedule);
      }}
    />
  );
}
