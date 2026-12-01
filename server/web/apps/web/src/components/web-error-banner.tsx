'use client';

import type { ComponentProps, JSX } from 'react';
import { ErrorBanner } from '@canopy/ui-shared/components';
import { ReportThisAction } from '@canopy/ui-app/feedback';
import { useBrand } from './brand-provider';

type Props = Omit<
  ComponentProps<typeof ErrorBanner>,
  'displayPolicy' | 'reportAction'
>;

/**
 * Web uses its existing fail-closed display policy. The banner renders the
 * report action only beside a defect, with the error whose reference it
 * shows; reporting owns its boundary.
 */
export function WebErrorBanner(props: Props): JSX.Element | null {
  const brand = useBrand();
  return (
    <ErrorBanner
      {...props}
      displayPolicy={{}}
      reportAction={(defect): JSX.Element => (
        <ReportThisAction error={defect} appName={brand.displayName} />
      )}
    />
  );
}
