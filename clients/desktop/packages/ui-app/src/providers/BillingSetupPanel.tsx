'use client';

import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import type { ProviderChoiceModel } from '@canopy/app-state/provider-choice';
import { ProviderChooser, type ProviderChooserProps } from './ProviderChooser';

export const BILLING_SETUP_GATE_TITLE = 'Choose how your agents run';

export const BILLING_SETUP_GATE_INTRO =
  'Connect a provider to start a chat. You can change this anytime in Settings.';

export interface BillingSetupPanelProps<
  TModel extends ProviderChoiceModel,
> extends ProviderChooserProps<TModel> {
  readonly moreProviders?: ReactNode;
  readonly focusOnMount?: boolean;
}

export function BillingSetupPanel<TModel extends ProviderChoiceModel>({
  moreProviders,
  focusOnMount = false,
  link,
  dataTestId = 'billing-setup-panel',
  ...chooser
}: BillingSetupPanelProps<TModel>): JSX.Element {
  const regionRef = useRef<HTMLElement | null>(null);
  const focusOnMountRef = useRef(focusOnMount);
  useEffect(() => {
    if (focusOnMountRef.current) {
      regionRef.current?.focus({ preventScroll: true });
    }
  }, []);
  const tail =
    moreProviders !== undefined || link !== undefined ? (
      <>
        {moreProviders}
        {link}
      </>
    ) : undefined;
  return (
    <section
      ref={regionRef}
      tabIndex={-1}
      aria-label={typeof chooser.title === 'string' ? chooser.title : undefined}
      className="flex w-full min-w-0 flex-col outline-none"
      data-testid={dataTestId}
    >
      <ProviderChooser
        {...chooser}
        {...(tail !== undefined ? { link: tail } : {})}
      />
    </section>
  );
}
