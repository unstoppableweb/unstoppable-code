'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';

export function OrganizationInviteButton({
  onClick,
  testId,
}: {
  readonly onClick: () => void;
  readonly testId?: string;
}): JSX.Element {
  return (
    <Button
      size="compact"
      variant="primary"
      data-testid={testId}
      onClick={onClick}
    >
      Invite a teammate
    </Button>
  );
}
