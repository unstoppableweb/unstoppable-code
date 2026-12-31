'use client';

import type { JSX } from 'react';
import { Button, Tooltip } from '@canopy/ui-shared/components';
import { PencilIcon } from '@canopy/ui-shared/icons/AppIcons';

/** The small muted pencil that changes a Bot's setup, named by its tooltip. */
export function BotSetupEditButton({
  label,
  onClick,
  testId,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly testId: string;
}): JSX.Element {
  return (
    <Tooltip label={label}>
      <Button
        variant="ghost"
        size="xs"
        iconOnly
        aria-label={label}
        onClick={onClick}
        data-testid={testId}
      >
        <PencilIcon size="sm" className="fg-tertiary" />
      </Button>
    </Tooltip>
  );
}
