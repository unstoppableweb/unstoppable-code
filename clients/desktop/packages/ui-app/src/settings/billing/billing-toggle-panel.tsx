'use client';

import type { JSX, ReactNode } from 'react';
import {
  TextLink,
  ErrorBanner,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { Divider } from '@canopy/ui-shared/components';

export interface BillingTogglePanelProps {
  testId: string;
  toggleTestId: string;
  title: string;
  description: ReactNode;
  learnMoreHref?: string;
  checked: boolean;
  ariaLabel: string;
  disabled: boolean;
  onToggle: () => void;
  error: string | null;
  children?: ReactNode;
}

export function BillingTogglePanel({
  testId,
  toggleTestId,
  title,
  description,
  learnMoreHref,
  checked,
  ariaLabel,
  disabled,
  onToggle,
  error,
  children,
}: BillingTogglePanelProps): JSX.Element {
  return (
    <div className="pt-4">
      <Divider />
      <div className="pt-4" data-testid={testId}>
        <div className="flex flex-col gap-1">
          <p className="text-s font-medium fg-primary">{title}</p>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs fg-secondary">{description}</p>
              {learnMoreHref ? (
                <TextLink
                  href={learnMoreHref}
                  target="_blank"
                  rel="noreferrer"
                  size="xs"
                >
                  Learn more
                </TextLink>
              ) : null}
            </div>
            <ToggleSwitch
              checked={checked}
              label={ariaLabel}
              disabled={disabled}
              onChange={() => onToggle()}
              dataTestId={toggleTestId}
            />
          </div>
        </div>
        <div className="pt-2 empty:hidden">
          <ErrorBanner
            errorSource="billing-toggle-panel"
            className=""
            error={error}
          />
        </div>

        {children}
      </div>
    </div>
  );
}
