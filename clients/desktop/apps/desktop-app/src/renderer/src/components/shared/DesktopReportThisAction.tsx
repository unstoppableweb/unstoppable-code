import { useMemo, type ComponentProps, type JSX, type ReactNode } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  CanopyClientProvider,
  useOptionalCanopyClient,
} from '@canopy/app-state';
import { ReportActionBoundary, ReportThisAction } from '@canopy/ui-app';
import { useCanopyCloudConnected } from '@/hooks/useCanopyCloudConnected';

type Props = ComponentProps<typeof ReportThisAction>;

export function DesktopReportThisAction(props: Props): JSX.Element {
  return (
    <ReportActionBoundary referenceId={props.error.referenceId}>
      <DesktopReportEligibility>
        {(eligible): ReactNode =>
          eligible ? <ReportThisAction {...props} /> : null
        }
      </DesktopReportEligibility>
    </ReportActionBoundary>
  );
}

export function DesktopReportEligibility({
  children,
}: {
  children: (eligible: boolean) => ReactNode;
}): JSX.Element {
  const connected = useCanopyCloudConnected();
  const client = useOptionalCanopyClient();
  const reportClient = useMemo<CanopyClient | null>(() => {
    if (connected !== true || !client) return null;
    return {
      capabilities: { ...client.capabilities, feedbackReports: true },
      ...(client.feedback ? { feedback: client.feedback } : {}),
      query: client.query.bind(client),
      command: client.command.bind(client),
      subscribe: client.subscribe.bind(client),
    };
  }, [client, connected]);
  return reportClient ? (
    <CanopyClientProvider client={reportClient}>
      {children(true)}
    </CanopyClientProvider>
  ) : (
    <>{children(false)}</>
  );
}
