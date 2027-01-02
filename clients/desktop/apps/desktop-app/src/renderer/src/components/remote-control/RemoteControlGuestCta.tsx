import type { JSX } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { Button } from '@/components/shared/Button';
import { GUEST_WORK_PRESERVED } from '@/lib/guest-cta-copy';
import { Surface } from '@canopy/ui-shared/components';

interface RemoteControlGuestCtaProps {
  onCreateAccount: () => void;
  className?: string;
}

export function RemoteControlGuestCta({
  onCreateAccount,
  className = '',
}: RemoteControlGuestCtaProps): JSX.Element {
  return (
    <Surface
      variant="subtle"
      padding="compact"
      data-testid="remote-control-guest-cta"
    >
      <div
        className={`flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between ${className}`}
      >
        <p className="text-s fg-secondary">
          Create an account to unlock {REMOTE_CONTROL_LABEL}.{' '}
          {GUEST_WORK_PRESERVED}
        </p>
        <Button
          variant="primary"
          size="compact"
          onClick={onCreateAccount}
          data-testid="remote-control-guest-cta-button"
        >
          Log in
        </Button>
      </div>
    </Surface>
  );
}
