import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';

export interface SidebarGuestProjectsCardProps {
  readonly signInHref: string;
  readonly onActivate?: () => void;
  readonly testId?: string;
}

export function SidebarGuestProjectsCard({
  signInHref,
  onActivate,
  testId = 'remote-control-sidebar-guest-projects-card',
}: SidebarGuestProjectsCardProps): JSX.Element {
  return (
    <div className="px-1 empty:hidden" data-testid={testId}>
      <div className="flex flex-col items-start gap-2 px-3 py-2.5">
        <p className="text-s fg-secondary">
          Run agents on your own repos and keep every chat across your devices.
        </p>
        <Button
          href={signInHref}
          data-testid={`${testId}-action`}
          onClick={onActivate}
          onAuxClick={(event): void => {
            if (event.button === 1) onActivate?.();
          }}
          variant="secondary"
          size="sm"
          className="max-w-full"
        >
          Create an account
        </Button>
      </div>
    </div>
  );
}
