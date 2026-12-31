'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { SETTINGS_CARD_ROW_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';

/**
 * General's delete row, drawn by the loaded danger zone and its route
 * skeleton alike. Light so the route skeleton can import it.
 */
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
          {/* One line; the rest (what is kept, what moves) is in the
              confirmation, and a live subscription has its own error. */}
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
