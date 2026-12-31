import { useEffect, type JSX } from 'react';
import {
  CopyDetailsButton,
  ErrorFallback,
  TextLink,
} from '@canopy/ui-shared/components';
import {
  BACKGROUND_SERVICE_IT_HELP_LABEL,
  BACKGROUND_SERVICE_RESTARTING_LABEL,
  BACKGROUND_SERVICE_RESTART_LABEL,
  backgroundServiceCopyAction,
  backgroundServiceRetryHelps,
  backgroundServiceStartupFailureMessage,
  recordSurfacedError,
} from '@canopy/ui-shared/lib';
import type { useLocalBackgroundServiceNotice } from '@/components/background-service/useLocalBackgroundServiceNotice';
import { useRestartApp } from '@/hooks/useRestartApp';
import { brand } from '@/lib/brand';

type LocalBackgroundService = ReturnType<
  typeof useLocalBackgroundServiceNotice
>;

export function StartupFailedScreen({
  service,
  onRetry,
}: {
  service: LocalBackgroundService;
  onRetry?: () => void;
}): JSX.Element {
  const { restarting, unavailable, restart } = useRestartApp();
  const status = service?.status;
  const recovery =
    status?.recovery === 'restart_app'
      ? 'restart'
      : onRetry && (status === undefined || backgroundServiceRetryHelps(status))
        ? 'retry'
        : 'none';
  const copyAction =
    status &&
    backgroundServiceCopyAction({
      status,
      place: 'this-computer',
      ...(service?.itDetails !== undefined && {
        itDetails: service.itDetails,
      }),
    });
  const copyIsTheStep =
    copyAction?.forIt === true || status?.reason === 'data_folder_mismatch';
  const helpUrl =
    status?.reason === 'security_policy_blocked' ? service?.helpUrl : undefined;
  const openHelp = service?.onOpenHelp;
  const action =
    recovery === 'restart' && !unavailable
      ? {
          recoveryLabel: BACKGROUND_SERVICE_RESTART_LABEL,
          recoveringLabel: BACKGROUND_SERVICE_RESTARTING_LABEL,
          recovering: restarting,
          onRecover: restart,
        }
      : recovery === 'retry'
        ? { recovering: status?.retry === 'running', onRecover: onRetry }
        : {};
  const message = backgroundServiceStartupFailureMessage({
    appName: brand.displayName,
    status,
    recovery,
    restartUnavailable: unavailable,
    repairCommand: service?.repairCommand,
  });
  useEffect(() => {
    recordSurfacedError({
      chokePoint: 'banner',
      surface: 'banner',
      identifier: 'git-gate-error',
      text: message,
    });
  }, [message]);
  return (
    <ErrorFallback
      layout="window"
      testId="git-gate-error"
      message={message}
      reportAction={
        <>
          {copyAction ? (
            <CopyDetailsButton
              details={copyAction.value}
              {...(copyIsTheStep && { label: copyAction.label })}
            />
          ) : null}
          {helpUrl ? (
            <TextLink
              href={helpUrl}
              variant="inline"
              target="_blank"
              rel="noreferrer"
              data-testid="git-gate-security-policy-help"
              {...(openHelp && {
                onClick: (event): void => {
                  event.preventDefault();
                  openHelp(helpUrl);
                },
              })}
            >
              {BACKGROUND_SERVICE_IT_HELP_LABEL}
            </TextLink>
          ) : null}
        </>
      }
      {...action}
    />
  );
}
