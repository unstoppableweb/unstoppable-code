import type { ComponentProps, JSX } from 'react';
import { ErrorBanner } from '@canopy/ui-shared/components';
import { brandText } from '@/lib/brand';
import { rendererAppErrorDisplayPolicy } from '@/lib/renderer-app-error';
import { DesktopReportThisAction } from './DesktopReportThisAction';
import { DesktopRestartAppAction } from './DesktopRestartAppAction';

type Props = Omit<
  ComponentProps<typeof ErrorBanner>,
  'displayPolicy' | 'reportAction'
>;

export function DesktopErrorBanner(props: Props): JSX.Element | null {
  const { error, secondaryAction, primaryAction } = props;
  const restart =
    secondaryAction === undefined &&
    primaryAction === undefined &&
    typeof error === 'object' &&
    error !== null &&
    error.code === 'external.background_service_unavailable';
  return (
    <ErrorBanner
      {...props}
      {...(restart ? { primaryAction: <DesktopRestartAppAction /> } : {})}
      displayPolicy={rendererAppErrorDisplayPolicy}
      reportAction={(defect): JSX.Element => (
        <DesktopReportThisAction error={defect} appName={brandText.appName} />
      )}
    />
  );
}
