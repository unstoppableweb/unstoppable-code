import type { JSX } from 'react';
import {
  LabsBadge,
  SettingsButtonRow,
  SettingsMarkLabel,
} from '@canopy/ui-shared/components';
import { GrokLogo } from '@/components/GrokLogo';

const CURSOR_UNIFY_ACCOUNTS_URL = 'https://cursor.com/unify';

export function GrokUnifyRow({
  preview = false,
}: {
  readonly preview?: boolean;
}): JSX.Element {
  return (
    <SettingsButtonRow
      trailing="add"
      rowTestId="grok-unify"
      data-testid="grok-unify-accounts"
      aria-label="Grok: unify accounts"
      tooltip="Opens Cursor's page for unifying your accounts. Once they are unified, your Grok plan shows next to your Cursor login."
      onClick={(): void => {
        void window.api.browser.openExternal({
          url: CURSOR_UNIFY_ACCOUNTS_URL,
        });
      }}
      label={
        <SettingsMarkLabel
          mark={
            <GrokLogo
              data-testid="grok-unify-logo"
              width={16}
              height={16}
              className="shrink-0"
              aria-hidden
            />
          }
          title="Grok"
          {...(preview ? { badge: <LabsBadge /> } : {})}
          subtitle="Grok is now merged with Cursor. Unify your accounts, then log in with Cursor."
        />
      }
    />
  );
}
