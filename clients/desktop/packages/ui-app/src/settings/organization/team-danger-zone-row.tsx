'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { SETTINGS_CARD_ROW_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';

export function DeleteOrganizationRow({
  onDelete,
}: {
  readonly onDelete: () => void;
}): JSX.Element {
  return (
    <div className={SETTINGS_CARD_ROW_CLASS}>
      <div className="min-w-0">
        <div className="text-s font-medium fg-primary">Delete organization</div>
        <p className="text-xs text-pretty fg-secondary">
          Removes it for everyone, with its teams, invites and settings.
        </p>
      </div>
      <Button
        size="compact"
        variant="ghost-destructive"
        onClick={onDelete}
        data-testid="team-delete"
      >
        Delete…
      </Button>
    </div>
  );
}
