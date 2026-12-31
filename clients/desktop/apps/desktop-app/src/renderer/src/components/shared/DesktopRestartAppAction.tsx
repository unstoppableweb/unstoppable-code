import type { JSX } from 'react';
import {
  NoticeButton,
  type NoticeButtonVariant,
} from '@canopy/ui-shared/components';
import {
  BACKGROUND_SERVICE_RESTART_LABEL,
  BACKGROUND_SERVICE_RESTARTING_LABEL,
  backgroundServiceNoticeCopy,
} from '@canopy/ui-shared/lib';
import { useRestartApp } from '@/hooks/useRestartApp';

export function DesktopRestartAppAction({
  variant = 'primary',
}: {
  variant?: NoticeButtonVariant;
}): JSX.Element {
  const { restarting, unavailable, restart } = useRestartApp();

  return (
    <>
      {unavailable ? (
        <span
          role="status"
          className="text-xs fg-secondary"
          data-testid="background-service-restart-unavailable"
        >
          {backgroundServiceNoticeCopy('idle', 'restart_app', true).message}
        </span>
      ) : null}
      <NoticeButton
        variant={variant}
        busy={restarting}
        busyLabel={BACKGROUND_SERVICE_RESTARTING_LABEL}
        onClick={restart}
        data-testid="background-service-restart"
      >
        {BACKGROUND_SERVICE_RESTART_LABEL}
      </NoticeButton>
    </>
  );
}
